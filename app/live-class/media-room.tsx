"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styles from "./room.module.css";

type ParticipantRole = "teacher" | "student";
type MediaKind = "audio" | "video";
type PeerSignalType = "offer" | "answer" | "candidate";
type PeerMediaDirection = "t2s" | "s2t";
type VideoTrackSource = "camera" | "screen";
type ViewMode = "speaker" | "gallery";
type StripPosition = "right" | "left" | "top" | "bottom";
type PeerSignalPayload =
  | (RTCIceCandidateInit & {
      peerConnectionId?: string;
      direction?: PeerMediaDirection;
    })
  | (RTCSessionDescriptionInit & {
      videoSources?: Record<string, VideoTrackSource>;
      peerConnectionId?: string;
      negotiationId?: string;
      direction?: PeerMediaDirection;
    });

interface PendingPeerCandidate {
  candidate: RTCIceCandidateInit;
  peerConnectionId?: string;
}

const VIEW_PREFERENCES_KEY = "tgf-live-class-view-preferences";

interface Participant {
  id: string;
  userId: string;
  name: string;
  role: ParticipantRole;
  micAllowed: boolean;
  microphoneOn: boolean;
  cameraOn: boolean;
  screenOn: boolean;
  profilePhotoUrl: string;
  gender: string;
}

interface MediaStreamEntry {
  participantId: string;
  kind: MediaKind;
  name: string;
  source: "camera" | "screen" | "microphone";
  active: boolean;
  stream: MediaStream;
}

interface PeerSignal {
  id: number;
  fromParticipantId: string;
  type: PeerSignalType;
  payload: PeerSignalPayload;
}

interface PeerMediaResponse {
  participants: Participant[];
  signals: PeerSignal[];
  cursor: number;
  iceServers: RTCIceServer[];
  turnConfigured?: boolean;
}

class MediaRequestError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
    this.name = "MediaRequestError";
  }
}

interface PeerConnectionState {
  participantId: string;
  direction: PeerMediaDirection;
  connectionId: string;
  pendingNegotiationId: string | null;
  connection: RTCPeerConnection;
  videoSender: RTCRtpSender | null;
  screenSender: RTCRtpSender | null;
  audioSender: RTCRtpSender | null;
  statsTimer: number | null;
  screenBitrate: number;
}

function getPeerSenders(peerState: PeerConnectionState) {
  const { videoSender, screenSender, audioSender } = peerState;
  if (!videoSender || !audioSender) {
    throw new Error("Media transceivers are not ready for this peer connection.");
  }
  return { videoSender, screenSender, audioSender };
}

function peerConnectionKey(participantId: string, direction: PeerMediaDirection) {
  return `${direction}:${participantId}`;
}

interface LiveMediaRoomProps {
  sessionId: string;
  role: "teacher" | "learner";
  classStatus: "scheduled" | "live";
  teacherName: string;
  onRecordingStream: (stream: MediaStream | null) => void;
  onRecordingAudioResume: (resume: (() => Promise<void>) | null) => void;
}

async function requestMediaJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...init,
  });
  let result: (T & { error?: string; code?: string }) | null = null;
  try {
    result = await response.json() as T & { error?: string };
  } catch {
    if (response.ok) throw new Error("The media service returned an invalid response.");
  }
  if (!response.ok) {
    throw new MediaRequestError(
      result?.error || `The media request failed (${response.status}).`,
      response.status,
      result?.code,
    );
  }
  if (!result) throw new Error("The media service returned an empty response.");
  return result;
}

function mediaError(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

function logMedia(event: string, details: Record<string, unknown> = {}) {
  if (typeof window === "undefined" || new URLSearchParams(window.location.search).get("debug") !== "1") return;
  console.info("[live-class-media]", event, details);
}

function addVideoSourceLabels(
  connection: RTCPeerConnection,
  videoSender: RTCRtpSender,
  screenSender: RTCRtpSender | null,
  description: RTCSessionDescriptionInit,
): RTCSessionDescriptionInit & { videoSources: Record<string, VideoTrackSource> } {
  const videoSources: Record<string, VideoTrackSource> = {};
  for (const transceiver of connection.getTransceivers()) {
    if (!transceiver.mid) continue;
    if (transceiver.sender === videoSender) videoSources[transceiver.mid] = "camera";
    if (screenSender && transceiver.sender === screenSender) videoSources[transceiver.mid] = "screen";
  }
  return { ...description, videoSources };
}

function getActiveVideoTrack(stream: MediaStream | null): MediaStreamTrack | null {
  return stream?.getVideoTracks().find((track) =>
    track.readyState === "live" && !track.muted) || null;
}

function describeVideoSections(sdp: string | undefined) {
  if (!sdp) return [];
  const sections: string[][] = [];
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) sections.push([line]);
    else if (sections.length) sections[sections.length - 1].push(line);
  }
  return sections
    .filter((section) => section[0].startsWith("m=video"))
    .map((section) => {
      const port = Number(section[0].match(/^m=video\s+(\d+)/)?.[1] || 0);
      const direction = section.find((line) => /^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line))
        ?.slice(2) || "sendrecv";
      return {
        mid: section.find((line) => line.startsWith("a=mid:"))?.slice(6) || null,
        port,
        direction,
        active: port > 0 && (direction === "sendrecv" || direction === "sendonly"),
      };
    });
}

function describeMediaSections(sdp: string | undefined) {
  if (!sdp) return [];
  const sections: string[][] = [];
  let sessionDirection: string | undefined;
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith("m=")) sections.push([line]);
    else if (sections.length) sections[sections.length - 1].push(line);
    else if (/^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line)) sessionDirection = line.slice(2);
  }
  return sections
    .map((section) => {
      const match = section[0].match(/^m=(audio|video)\s+(\d+)/);
      if (!match) return null;
      const port = Number(match[2]);
      const direction = section.find((line) => /^a=(sendrecv|sendonly|recvonly|inactive)$/.test(line))
        ?.slice(2) || sessionDirection || "sendrecv";
      return {
        kind: match[1],
        mid: section.find((line) => line.startsWith("a=mid:"))?.slice(6) || null,
        port,
        portZero: port === 0,
        direction,
      };
    })
    .filter((section): section is NonNullable<typeof section> => section !== null);
}

function describeTracks(stream: MediaStream | null) {
  return stream?.getTracks().map((track) => ({
    kind: track.kind,
    id: track.id,
    enabled: track.enabled,
    muted: track.muted,
    readyState: track.readyState,
  })) || [];
}

function describeTrack(track: MediaStreamTrack | null) {
  return track ? {
    kind: track.kind,
    id: track.id,
    enabled: track.enabled,
    muted: track.muted,
    readyState: track.readyState,
  } : null;
}

interface CandidatePairSummary {
  localType: string;
  remoteType: string;
  protocol: string;
}

interface PeerQualitySummary {
  roundTripMs: number | null;
  packetLossPercent: number | null;
  videoBitrateKbps: number | null;
  resolution: string;
  poorConnection: boolean;
}

function trackStatus(streams: Array<MediaStream | null>, kind: MediaKind): string {
  const tracks = streams.flatMap((stream) =>
    stream?.getTracks().filter((track) => track.kind === kind) || []);
  if (tracks.length === 0) return "none";
  return tracks.map((track) =>
    `${track.readyState}${track.muted ? " muted" : ""}${track.enabled ? "" : " disabled"}`).join(", ");
}

async function logSelectedCandidatePair(
  connection: RTCPeerConnection,
  participantId: string,
): Promise<CandidatePairSummary | null> {
  try {
    const stats = await connection.getStats();
    const transport = [...stats.values()].find((report) => report.type === "transport") as RTCTransportStats | undefined;
    const selectedPairId = transport?.selectedCandidatePairId;
    const pair = (selectedPairId ? stats.get(selectedPairId) : undefined) ||
      [...stats.values()].find((report) =>
        report.type === "candidate-pair" &&
        (report as RTCIceCandidatePairStats).state === "succeeded" &&
        (report as RTCIceCandidatePairStats).nominated);
    if (!pair) {
      logMedia("ICE selected candidate pair unavailable", {
        participantId,
        iceConnectionState: connection.iceConnectionState,
      });
      return null;
    }

    const candidatePair = pair as RTCIceCandidatePairStats;
    const local = stats.get(candidatePair.localCandidateId) as (RTCStats & {
      candidateType?: string;
      protocol?: string;
    }) | undefined;
    const remote = stats.get(candidatePair.remoteCandidateId) as (RTCStats & {
      candidateType?: string;
      protocol?: string;
    }) | undefined;
    const summary = {
      localType: local?.candidateType || "unknown",
      remoteType: remote?.candidateType || "unknown",
      protocol: local?.protocol || remote?.protocol || "unknown",
    };
    logMedia("ICE selected candidate pair", {
      participantId,
      ...summary,
      state: candidatePair.state,
      nominated: candidatePair.nominated,
      bytesSent: candidatePair.bytesSent,
      bytesReceived: candidatePair.bytesReceived,
    });
    return summary;
  } catch (reason) {
    logMedia("ICE candidate pair stats failed", { participantId, error: String(reason) });
    return null;
  }
}

async function setSenderBitrate(sender: RTCRtpSender, maxBitrate: number, label: string) {
  const parameters = sender.getParameters();
  if (!parameters.encodings.length) return;
  parameters.encodings = parameters.encodings.map((encoding) => ({
    ...encoding,
    maxBitrate,
  }));
  try {
    await sender.setParameters(parameters);
    logMedia("sender bitrate capped", { label, maxBitrate });
  } catch (reason) {
    logMedia("sender bitrate cap unavailable", { label, error: mediaError(reason, "The browser rejected the bitrate cap.") });
  }
}

function ControlIcon({ name }: { name: "microphone" | "microphone-off" | "camera" | "camera-off" | "screen" | "microphone-all" }) {
  const paths = {
    microphone: <><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" /></>,
    "microphone-off": <><path d="M5 10v2a7 7 0 0 0 12 4.9M19 10v2a7 7 0 0 1-.2 1.7M12 19v3m-4 0h8" /><path d="M9 6V5a3 3 0 0 1 5.8-1M15 10v2a3 3 0 0 1-5.8 1M3 3l18 18" /></>,
    camera: <><rect x="3" y="6" width="13" height="12" rx="2" /><path d="m16 10 5-3v10l-5-3" /></>,
    "camera-off": <><path d="M16 10l5-3v10l-5-3M9 6h5a2 2 0 0 1 2 2v1M16 15v1a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2M3 3l18 18" /></>,
    screen: <><rect x="3" y="4" width="18" height="13" rx="2" /><path d="M8 21h8m-4-4v4" /></>,
    "microphone-all": <><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8M19 4v4m-2-2h4" /></>,
  };
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

export function ParticipantAvatar({
  name,
  photoUrl,
  gender,
}: {
  name: string;
  photoUrl: string;
  gender: string;
}) {
  if (photoUrl) return <img className={styles.participantAvatar} src={photoUrl} alt="" />;
  if (gender === "male" || gender === "female") {
    return (
      <svg className={styles.participantAvatar} viewBox="0 0 48 48" aria-hidden="true">
        <circle cx="24" cy="24" r="24" fill={gender === "male" ? "#d9e8f4" : "#f3dbe5"} />
        <path d="M9 44c1.7-8.3 7-12.5 15-12.5S37.3 35.7 39 44" fill={gender === "male" ? "#46729a" : "#9c5472"} />
        <circle cx="24" cy="20" r="9" fill="#efc7a9" />
        {gender === "male"
          ? <path d="M15 19c0-7 3.2-10.5 9-10.5S33 12 33 19l-3.5-3-3.2 1-3.2-1-3.8 3z" fill="#394a59" />
          : <path d="M13.5 21c-1-10 3.1-14 10.5-14s11.5 4 10.5 14l-2.5 2v-8c-5.8 2-10.2 2-16 0v8z" fill="#513746" />}
      </svg>
    );
  }
  return <span className={styles.participantInitial} aria-hidden="true">{name.trim().charAt(0).toUpperCase() || "?"}</span>;
}

function VideoView({
  stream,
  label,
  className,
  muted = true,
  playPrompt = "Tap to join audio/video",
}: {
  stream: MediaStream;
  label: string;
  className: string;
  muted?: boolean;
  playPrompt?: string;
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [needsGesture, setNeedsGesture] = useState(false);
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.srcObject = stream;
    logMedia("video track attached", {
      label,
      streamId: stream.id,
      muted: video.muted,
      autoPlay: video.autoplay,
      playsInline: video.playsInline,
      width: video.clientWidth,
      height: video.clientHeight,
      tracks: describeTracks(stream),
    });
    const playVideo = () => {
      void video.play().then(() => setNeedsGesture(false)).catch((error: unknown) => {
        setNeedsGesture(true);
        logMedia("video playback blocked", { label, error: mediaError(error, "Playback was blocked.") });
      });
    };
    const onPlaying = () => {
      setNeedsGesture(false);
      logMedia("video playback started", {
        label,
        width: video.videoWidth,
        height: video.videoHeight,
        muted: video.muted,
        autoPlay: video.autoplay,
        playsInline: video.playsInline,
        tracks: describeTracks(stream),
      });
    };
    const tracks = stream.getVideoTracks();
    tracks.forEach((track) => track.addEventListener("unmute", playVideo));
    video.addEventListener("loadedmetadata", playVideo);
    video.addEventListener("loadeddata", playVideo);
    video.addEventListener("playing", onPlaying);
    playVideo();
    return () => {
      tracks.forEach((track) => track.removeEventListener("unmute", playVideo));
      video.removeEventListener("loadedmetadata", playVideo);
      video.removeEventListener("loadeddata", playVideo);
      video.removeEventListener("playing", onPlaying);
      video.srcObject = null;
    };
  }, [label, stream]);
  return (
    <>
      <video ref={videoRef} className={className} autoPlay muted={muted} playsInline aria-label={label} />
      {needsGesture && (
        <button
          className={styles.videoEnableButton}
          type="button"
          onClick={() => {
            const video = videoRef.current;
            if (!video) return;
            void video.play().then(() => setNeedsGesture(false)).catch((error: unknown) =>
              logMedia("video playback still blocked", { label, error: mediaError(error, "Playback remains blocked.") }));
          }}
        >
          {playPrompt}
        </button>
      )}
    </>
  );
}

function AudioView({ stream, participantName }: { stream: MediaStream; participantName: string }) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [needsGesture, setNeedsGesture] = useState(false);
  useEffect(() => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.srcObject = stream;
    audio.muted = false;
    audio.volume = 1;
    logMedia("audio track attached", { participantName, streamId: stream.id, tracks: describeTracks(stream) });
    const playAudio = () => {
      void audio.play().then(() => setNeedsGesture(false)).catch((error: unknown) => {
        setNeedsGesture(true);
        logMedia("audio playback blocked", { participantName, error: mediaError(error, "Playback requires a user gesture.") });
      });
    };
    const tracks = stream.getAudioTracks();
    tracks.forEach((track) => track.addEventListener("unmute", playAudio));
    audio.addEventListener("loadedmetadata", playAudio);
    playAudio();
    return () => {
      tracks.forEach((track) => track.removeEventListener("unmute", playAudio));
      audio.removeEventListener("loadedmetadata", playAudio);
      audio.srcObject = null;
    };
  }, [participantName, stream]);

  const enableSound = async () => {
    const audio = audioRef.current;
    if (!audio) return;
    audio.muted = false;
    audio.volume = 1;
    try {
      await audio.play();
      setNeedsGesture(false);
      logMedia("audio playback enabled", { participantName });
    } catch (error) {
      logMedia("audio playback still blocked", { participantName, error: mediaError(error, "Playback remains blocked.") });
    }
  };

  return (
    <>
      <audio ref={audioRef} autoPlay />
      {needsGesture && (
        <button className={styles.audioEnableButton} type="button" onClick={() => void enableSound()}>
          Tap to join audio/video
        </button>
      )}
    </>
  );
}

function ParticipantTile({
  participant,
  stream,
  microphoneStatus,
  connectionStatus,
  isSelf,
  isSpeaker,
  canManageMicrophone,
  onToggleMicrophone,
}: {
  participant: Participant;
  stream: MediaStream | null;
  microphoneStatus: "on" | "muted" | "connecting";
  connectionStatus: "connecting" | "reconnecting" | "connected";
  isSelf: boolean;
  isSpeaker: boolean;
  canManageMicrophone: boolean;
  onToggleMicrophone: () => void;
}) {
  const classes = [styles.participantCard, isSpeaker ? styles.activeSpeaker : ""].filter(Boolean).join(" ");
  return (
    <article className={classes} key={participant.id}>
      <div className={styles.participantVideo}>
        {stream
          ? <VideoView stream={stream} label={`${participant.name}'s camera`} className={styles.participantVideoElement} muted />
          : <ParticipantAvatar name={participant.name} photoUrl={participant.profilePhotoUrl} gender={participant.gender} />}
        {participant.cameraOn && !stream && (
          <span className={styles.cameraOffIndicator}>
            {connectionStatus === "reconnecting"
              ? "Reconnecting"
              : connectionStatus === "connected"
                ? "Waiting for video"
                : "Connecting video"}
          </span>
        )}
        {!participant.cameraOn && (
          <span className={styles.cameraOffIndicator} aria-label="Camera off">
            <ControlIcon name="camera-off" /> Camera off
          </span>
        )}
        <span
          className={styles.participantMic}
          aria-label={microphoneStatus === "on" ? "Microphone track active" : microphoneStatus === "connecting" ? "Microphone connecting" : "Microphone muted"}
        >
          <ControlIcon name={microphoneStatus === "on" ? "microphone" : "microphone-off"} />
          {microphoneStatus === "on" ? "Mic on" : microphoneStatus === "connecting" ? "Mic connecting" : "Muted"}
        </span>
      </div>
      <div className={styles.participantMeta}>
        <strong>{participant.name}{isSelf ? " (you)" : ""}</strong>
        {canManageMicrophone && participant.role === "student" && (
          <button type="button" onClick={onToggleMicrophone}>
            {participant.micAllowed ? "Mute" : "Unmute"}
          </button>
        )}
      </div>
    </article>
  );
}

export default function LiveMediaRoom({
  sessionId,
  role,
  classStatus,
  teacherName,
  onRecordingStream,
  onRecordingAudioResume,
}: LiveMediaRoomProps) {
  const isTeacher = role === "teacher";
  const [participants, setParticipants] = useState<Participant[]>([]);
  const [remoteMedia, setRemoteMedia] = useState<MediaStreamEntry[]>([]);
  const [localVideo, setLocalVideo] = useState<MediaStream | null>(null);
  const [cameraOn, setCameraOn] = useState(false);
  const [microphoneOn, setMicrophoneOn] = useState(false);
  const [microphoneAllowed, setMicrophoneAllowed] = useState(isTeacher);
  const [screenOn, setScreenOn] = useState(false);
  const [mediaState, setMediaState] = useState<"connecting" | "connected" | "waiting" | "failed">(
    classStatus === "live" ? "connecting" : "waiting",
  );
  const [error, setError] = useState("");
  const [cameraError, setCameraError] = useState("");
  const [participantSearch, setParticipantSearch] = useState("");
  const [viewMode, setViewMode] = useState<ViewMode>("speaker");
  const [stripPosition, setStripPosition] = useState<StripPosition>("bottom");
  const [viewPreferencesLoaded, setViewPreferencesLoaded] = useState(false);
  const [activeSpeakerId, setActiveSpeakerId] = useState<string | null>(null);
  const [debugEnabled, setDebugEnabled] = useState(false);
  const [debugIceConfig, setDebugIceConfig] = useState<{ secureContext: boolean; hasTurnRelay: boolean } | null>(null);
  const [debugCandidatePairs, setDebugCandidatePairs] = useState<Record<string, CandidatePairSummary>>({});
  const [debugPeerStates, setDebugPeerStates] = useState<Record<string, { connection: string; ice: string; reconnecting: boolean }>>({});
  const [debugPeerQuality, setDebugPeerQuality] = useState<Record<string, PeerQualitySummary>>({});
  const [screenSharingSupported, setScreenSharingSupported] = useState(false);
  const mediaUrl = `/api/collaboration/sessions/${encodeURIComponent(sessionId)}/media`;
  const participantIdRef = useRef("");
  const cameraStreamRef = useRef<MediaStream | null>(null);
  const microphoneStreamRef = useRef<MediaStream | null>(null);
  const cameraCapturePromiseRef = useRef<Promise<MediaStream> | null>(null);
  const microphoneCapturePromiseRef = useRef<Promise<MediaStream> | null>(null);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const cameraOnRef = useRef(false);
  const microphoneOnRef = useRef(false);
  const screenOnRef = useRef(false);
  const microphoneAllowedRef = useRef(isTeacher);
  const heartbeatRef = useRef<(() => Promise<void>) | null>(null);
  const peerConnectionsRef = useRef(new Map<string, PeerConnectionState>());
  const localSendDirection: PeerMediaDirection = isTeacher ? "t2s" : "s2t";
  const incomingDirection: PeerMediaDirection = isTeacher ? "s2t" : "t2s";
  const peerProfilesRef = useRef(new Map<string, Participant>());
  const participantsRef = useRef<Participant[]>(participants);
  const iceRestartingPeersRef = useRef(new Set<string>());
  const iceRestartTimersRef = useRef(new Map<string, number>());
  const iceRestartAttemptsRef = useRef(new Map<string, number>());
  const poorCameraPeersRef = useRef(new Set<string>());
  const cameraQualityRef = useRef<"normal" | "reduced">("normal");
  const cameraQualityTransitionRef = useRef<Promise<void> | null>(null);
  const previousPeerStatsRef = useRef(new Map<string, {
    at: number;
    bytesSent: number;
    packetsReceived: number;
    packetsLost: number;
  }>());
  const permissionSnapshotRef = useRef("");
  const pendingCandidatesRef = useRef(new Map<string, PendingPeerCandidate[]>());
  const remotePeerConnectionIdsRef = useRef(new Map<string, string>());
  const remoteVideoSourcesRef = useRef(new Map<string, Map<string, VideoTrackSource>>());
  const initiatedOffersRef = useRef(new Set<string>());
  const iceServersRef = useRef<RTCIceServer[]>([]);
  const remoteMediaRef = useRef<MediaStreamEntry[]>(remoteMedia);
  const recordingAudioContextRef = useRef<AudioContext | null>(null);
  const recordingAudioDestinationRef = useRef<MediaStreamAudioDestinationNode | null>(null);
  const recordingAudioSourcesRef = useRef(new Map<string, MediaStreamAudioSourceNode>());

  remoteMediaRef.current = remoteMedia;
  participantsRef.current = participants;

  useEffect(() => {
    setDebugEnabled(new URLSearchParams(window.location.search).get("debug") === "1");
    setScreenSharingSupported(typeof navigator.mediaDevices?.getDisplayMedia === "function");
  }, []);

  useEffect(() => {
    try {
      const saved = localStorage.getItem(VIEW_PREFERENCES_KEY);
      if (saved) {
        const preferences = JSON.parse(saved) as { viewMode?: ViewMode; stripPosition?: StripPosition };
        if (preferences.viewMode === "speaker" || preferences.viewMode === "gallery") {
          setViewMode(preferences.viewMode);
        }
        if (["right", "left", "top", "bottom"].includes(preferences.stripPosition || "")) {
          setStripPosition(preferences.stripPosition as StripPosition);
        }
      }
    } catch (reason) {
      logMedia("view preferences could not be loaded", { error: String(reason) });
    } finally {
      setViewPreferencesLoaded(true);
    }
  }, []);

  useEffect(() => {
    if (!viewPreferencesLoaded) return;
    try {
      localStorage.setItem(VIEW_PREFERENCES_KEY, JSON.stringify({ viewMode, stripPosition }));
    } catch (reason) {
      logMedia("view preferences could not be saved", { error: String(reason) });
    }
  }, [stripPosition, viewMode, viewPreferencesLoaded]);

  const ensureCamera = useCallback(async () => {
    const currentTrack = cameraStreamRef.current?.getVideoTracks()[0];
    if (cameraStreamRef.current && currentTrack?.readyState === "live") return cameraStreamRef.current;
    if (cameraCapturePromiseRef.current) return cameraCapturePromiseRef.current;
    cameraStreamRef.current?.getTracks().forEach((track) => track.stop());
    cameraStreamRef.current = null;
    if (!navigator.mediaDevices?.getUserMedia) {
      const error = new Error("Camera access is not available in this browser.");
      logMedia("getUserMedia video failure", { error: error.message });
      throw error;
    }
    const capture = navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: isTeacher ? 1280 : 640, max: 1280 },
        height: { ideal: isTeacher ? 720 : 360, max: 720 },
        frameRate: { ideal: isTeacher ? 30 : 20, max: 30 },
        facingMode: "user",
      },
      audio: false,
    });
    cameraCapturePromiseRef.current = capture;
    try {
      const stream = await capture;
      if (!stream.getVideoTracks().length) throw new Error("The browser returned no camera track.");
      cameraStreamRef.current = stream;
      cameraQualityRef.current = "normal";
      cameraOnRef.current = true;
      setCameraOn(true);
      setLocalVideo(stream);
      setCameraError("");
      logMedia("getUserMedia video success", { tracks: describeTracks(stream) });
      return stream;
    } catch (reason) {
      logMedia("getUserMedia video failure", { error: mediaError(reason, "Camera access failed.") });
      throw reason;
    } finally {
      if (cameraCapturePromiseRef.current === capture) cameraCapturePromiseRef.current = null;
    }
  }, [isTeacher]);

  const setCameraCaptureQuality = useCallback(async (reduced: boolean) => {
    if (isTeacher) return;
    const quality = reduced ? "reduced" : "normal";
    if (cameraQualityRef.current === quality || cameraQualityTransitionRef.current) return;
    const track = cameraStreamRef.current?.getVideoTracks()[0];
    if (!track || track.readyState !== "live" || typeof track.applyConstraints !== "function") return;
    const constraints: MediaTrackConstraints = reduced
      ? {
        width: { ideal: 320, max: 640 },
        height: { ideal: 180, max: 360 },
        frameRate: { ideal: 15, max: 20 },
      }
      : {
        width: { ideal: 640, max: 1280 },
        height: { ideal: 360, max: 720 },
        frameRate: { ideal: 20, max: 30 },
      };
    const transition = track.applyConstraints(constraints)
      .then(() => {
        cameraQualityRef.current = quality;
        logMedia("student camera quality changed", { quality, settings: track.getSettings() });
      })
      .catch((reason: unknown) => {
        logMedia("student camera quality change failed", {
          quality,
          error: mediaError(reason, "The camera does not support this quality setting."),
        });
      })
      .finally(() => {
        cameraQualityTransitionRef.current = null;
      });
    cameraQualityTransitionRef.current = transition;
    await transition;
  }, [isTeacher]);

  const ensureMicrophone = useCallback(async () => {
    const currentTrack = microphoneStreamRef.current?.getAudioTracks()[0];
    if (microphoneStreamRef.current && currentTrack?.readyState === "live") return microphoneStreamRef.current;
    if (microphoneCapturePromiseRef.current) return microphoneCapturePromiseRef.current;
    microphoneStreamRef.current?.getTracks().forEach((track) => track.stop());
    microphoneStreamRef.current = null;
    if (!navigator.mediaDevices?.getUserMedia) {
      const error = new Error("Microphone access is not available in this browser.");
      logMedia("getUserMedia audio failure", { error: error.message });
      throw error;
    }
    const capture = navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    microphoneCapturePromiseRef.current = capture;
    try {
      const stream = await capture;
      const track = stream.getAudioTracks()[0];
      if (!track) throw new Error("The browser returned no microphone track.");
      if (track) track.enabled = false;
      microphoneStreamRef.current = stream;
      logMedia("getUserMedia audio success", { tracks: describeTracks(stream) });
      return stream;
    } catch (reason) {
      logMedia("getUserMedia audio failure", { error: mediaError(reason, "Microphone access failed.") });
      throw reason;
    } finally {
      if (microphoneCapturePromiseRef.current === capture) microphoneCapturePromiseRef.current = null;
    }
  }, []);

  const setMicrophone = useCallback(async (enabled: boolean) => {
    const permitted = isTeacher || microphoneAllowedRef.current;
    if (enabled && !permitted) {
      microphoneOnRef.current = false;
      setMicrophoneOn(false);
      return;
    }
    const stream = await ensureMicrophone();
    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error("No microphone was found.");
    const shouldPublish = enabled && permitted;
    track.enabled = shouldPublish;
    try {
      await Promise.all([...peerConnectionsRef.current.values()]
        .filter((peer) => peer.direction === localSendDirection)
        .map(({ audioSender }) => audioSender?.replaceTrack(shouldPublish ? track : null)));
    } catch (reason) {
      logMedia("local audio track publication failed", {
        tracks: describeTracks(new MediaStream([track])),
        permitted,
        error: mediaError(reason, "The microphone track could not be updated."),
      });
      throw reason;
    }
    logMedia(shouldPublish ? "microphone published" : "microphone unpublished", {
      tracks: describeTracks(shouldPublish ? new MediaStream([track]) : null),
      permitted,
      peers: [...peerConnectionsRef.current.values()]
        .filter((peer) => peer.direction === localSendDirection).length,
    });
    microphoneOnRef.current = shouldPublish;
    setMicrophoneOn(shouldPublish);
    await heartbeatRef.current?.();
  }, [ensureMicrophone, isTeacher, localSendDirection]);

  const upsertRemoteMedia = useCallback((
    participant: Participant,
    kind: MediaKind,
    source: MediaStreamEntry["source"],
    track: MediaStreamTrack,
  ) => {
    const stream = new MediaStream([track]);
    const matchesSource = (entry: MediaStreamEntry) =>
      entry.kind !== "video" || entry.source === source;
    const updateTrackState = (active: boolean) => {
      setRemoteMedia((current) => current.map((entry) =>
        entry.participantId === participant.id && entry.kind === kind && matchesSource(entry)
          ? { ...entry, active }
          : entry));
    };
    track.addEventListener("mute", () => updateTrackState(false));
    track.addEventListener("unmute", () => updateTrackState(true));
    track.addEventListener("ended", () => {
      setRemoteMedia((current) => current.filter((entry) =>
        entry.participantId !== participant.id || entry.kind !== kind || !matchesSource(entry)));
    }, { once: true });
    setRemoteMedia((current) => [
      ...current.filter((entry) => entry.participantId !== participant.id ||
        entry.kind !== kind || !matchesSource(entry)),
      {
        participantId: participant.id,
        kind,
        name: participant.name,
        source,
        active: !track.muted && track.readyState === "live",
        stream,
      },
    ]);
  }, []);

  useEffect(() => {
    let active = true;
    void ensureCamera().catch((reason: unknown) => {
      if (active) setCameraError(mediaError(reason, "The camera could not be opened."));
    });
    return () => {
      active = false;
      void cameraCapturePromiseRef.current?.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => undefined);
      void microphoneCapturePromiseRef.current?.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => undefined);
      for (const stream of [cameraStreamRef.current, microphoneStreamRef.current, screenStreamRef.current]) {
        stream?.getTracks().forEach((track) => track.stop());
      }
      cameraStreamRef.current = null;
      microphoneStreamRef.current = null;
      screenStreamRef.current = null;
      setLocalVideo(null);
    };
  }, [ensureCamera]);

  useEffect(() => {
    cameraOnRef.current = cameraOn;
    microphoneOnRef.current = microphoneOn;
    screenOnRef.current = screenOn;
  }, [cameraOn, microphoneOn, screenOn]);

  useEffect(() => {
    if (!isTeacher) {
      onRecordingStream(null);
      onRecordingAudioResume(null);
      return;
    }
    const canvas = document.createElement("canvas");
    canvas.width = 1280;
    canvas.height = 720;
    const context = canvas.getContext("2d");
    const AudioContextConstructor = window.AudioContext;
    if (!context || !AudioContextConstructor || typeof canvas.captureStream !== "function") {
      logMedia("recording stream unavailable", { hasCanvasContext: Boolean(context), hasAudioContext: Boolean(AudioContextConstructor) });
      onRecordingStream(null);
      return;
    }

    const audioContext = new AudioContextConstructor();
    const audioDestination = audioContext.createMediaStreamDestination();
    const canvasStream = canvas.captureStream(15);
    const recordingStream = new MediaStream([
      ...canvasStream.getVideoTracks(),
      ...audioDestination.stream.getAudioTracks(),
    ]);
    const videoElements = new Map<string, HTMLVideoElement>();
    let active = true;
    let frame = 0;

    recordingAudioContextRef.current = audioContext;
    recordingAudioDestinationRef.current = audioDestination;
    onRecordingStream(recordingStream);
    onRecordingAudioResume(async () => {
      if (audioContext.state !== "closed") await audioContext.resume();
    });
    void audioContext.resume().then(() => {
      logMedia("recording audio mixer ready", { state: audioContext.state });
    }).catch((error: unknown) => {
      logMedia("recording audio mixer resume failed", { error: mediaError(error, "Audio context could not resume.") });
    });

    const drawFrame = () => {
      if (!active) return;
      const localScreen = screenStreamRef.current;
      const entries = [
        ...(localScreen ? [{ key: "local-screen", name: "Tutor screen", stream: localScreen }] : []),
        ...(cameraStreamRef.current && cameraOnRef.current
          ? [{ key: "local-camera", name: isTeacher ? "Tutor" : "You", stream: cameraStreamRef.current }]
          : []),
        ...remoteMediaRef.current
          .filter((entry) => entry.kind === "video" && entry.active)
          .map((entry) => ({ key: `${entry.participantId}:${entry.source}`, name: entry.name, stream: entry.stream })),
      ];
      context.fillStyle = "#101719";
      context.fillRect(0, 0, canvas.width, canvas.height);
      const columns = Math.max(1, Math.ceil(Math.sqrt(entries.length)));
      const rows = Math.max(1, Math.ceil(entries.length / columns));
      const tileWidth = canvas.width / columns;
      const tileHeight = canvas.height / rows;

      entries.forEach((entry, index) => {
        let video = videoElements.get(entry.key);
        if (!video) {
          video = document.createElement("video");
          video.autoplay = true;
          video.muted = true;
          video.playsInline = true;
          video.srcObject = entry.stream;
          videoElements.set(entry.key, video);
          void video.play().catch((error: unknown) => {
            logMedia("recording video playback failed", { participant: entry.name, error: mediaError(error, "Video could not play." ) });
          });
        } else if (video.srcObject !== entry.stream) {
          video.srcObject = entry.stream;
          void video.play().catch(() => undefined);
        }
        const x = (index % columns) * tileWidth;
        const y = Math.floor(index / columns) * tileHeight;
        if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
          context.drawImage(video, x, y, tileWidth, tileHeight);
        }
        context.fillStyle = "rgba(0, 0, 0, 0.62)";
        context.fillRect(x + 12, y + tileHeight - 42, Math.min(tileWidth - 24, 260), 30);
        context.fillStyle = "#fff";
        context.font = "20px sans-serif";
        context.fillText(entry.name, x + 22, y + tileHeight - 21, tileWidth - 44);
      });
      frame = window.requestAnimationFrame(drawFrame);
    };
    frame = window.requestAnimationFrame(drawFrame);

    return () => {
      active = false;
      window.cancelAnimationFrame(frame);
      for (const video of videoElements.values()) video.srcObject = null;
      for (const source of recordingAudioSourcesRef.current.values()) source.disconnect();
      recordingAudioSourcesRef.current.clear();
      canvasStream.getTracks().forEach((track) => track.stop());
      if (audioContext.state !== "closed") void audioContext.close();
      recordingAudioContextRef.current = null;
      recordingAudioDestinationRef.current = null;
      onRecordingStream(null);
      onRecordingAudioResume(null);
    };
  }, [isTeacher, onRecordingAudioResume, onRecordingStream]);

  useEffect(() => {
    const destination = recordingAudioDestinationRef.current;
    const audioContext = recordingAudioContextRef.current;
    if (classStatus !== "live" || !destination || !audioContext) return;
    const streams = [
      ...(microphoneStreamRef.current ? [microphoneStreamRef.current] : []),
      ...remoteMedia.filter((entry) => entry.kind === "audio").map((entry) => entry.stream),
    ];
    const desiredIds = new Set(streams.map((stream) => stream.id));
    for (const stream of streams) {
      if (recordingAudioSourcesRef.current.has(stream.id)) continue;
      const source = audioContext.createMediaStreamSource(stream);
      source.connect(destination);
      recordingAudioSourcesRef.current.set(stream.id, source);
    }
    for (const [streamId, source] of recordingAudioSourcesRef.current) {
      if (desiredIds.has(streamId)) continue;
      source.disconnect();
      recordingAudioSourcesRef.current.delete(streamId);
    }
  }, [classStatus, microphoneOn, remoteMedia]);

  useEffect(() => {
    if (classStatus !== "live" || typeof window.AudioContext === "undefined") {
      setActiveSpeakerId(null);
      return;
    }
    const audioContext = new window.AudioContext();
    const analyzers: Array<{
      participantId: string;
      analyzer: AnalyserNode;
      source: MediaStreamAudioSourceNode;
      silentSink: GainNode;
    }> = [];
    const localParticipantId = participantIdRef.current;
    if (microphoneOn && localParticipantId && microphoneStreamRef.current) {
      const source = audioContext.createMediaStreamSource(microphoneStreamRef.current);
      const analyzer = audioContext.createAnalyser();
      analyzer.fftSize = 512;
      source.connect(analyzer);
      const silentSink = audioContext.createGain();
      silentSink.gain.value = 0;
      analyzer.connect(silentSink);
      silentSink.connect(audioContext.destination);
      analyzers.push({ participantId: localParticipantId, analyzer, source, silentSink });
    }
    for (const entry of remoteMedia.filter((media) => media.kind === "audio")) {
      const participant = participantsRef.current.find((profile) => profile.id === entry.participantId);
      if (!participant?.microphoneOn || (participant.role === "student" && !participant.micAllowed)) continue;
      const source = audioContext.createMediaStreamSource(entry.stream);
      const analyzer = audioContext.createAnalyser();
      analyzer.fftSize = 512;
      source.connect(analyzer);
      const silentSink = audioContext.createGain();
      silentSink.gain.value = 0;
      analyzer.connect(silentSink);
      silentSink.connect(audioContext.destination);
      analyzers.push({ participantId: participant.id, analyzer, source, silentSink });
    }
    if (analyzers.length === 0) {
      setActiveSpeakerId(null);
      void audioContext.close();
      return;
    }

    void audioContext.resume().catch((reason: unknown) =>
      logMedia("speaker meter audio context could not resume", { error: String(reason) }));
    const sampleBuffers = analyzers.map(({ analyzer }) => new Uint8Array(analyzer.fftSize));
    let lastVoiceAt = 0;
    const timer = window.setInterval(() => {
      let loudestParticipant = "";
      let loudestLevel = 0;
      analyzers.forEach(({ participantId, analyzer }, index) => {
        const samples = sampleBuffers[index];
        analyzer.getByteTimeDomainData(samples);
        const sum = samples.reduce((total, value) => total + ((value - 128) / 128) ** 2, 0);
        const level = Math.sqrt(sum / samples.length);
        if (level > loudestLevel) {
          loudestLevel = level;
          loudestParticipant = participantId;
        }
      });
      if (loudestLevel > 0.045) {
        lastVoiceAt = Date.now();
        setActiveSpeakerId((current) => current === loudestParticipant ? current : loudestParticipant);
      } else if (Date.now() - lastVoiceAt > 900) {
        setActiveSpeakerId((current) => current === null ? current : null);
      }
    }, 120);

    return () => {
      window.clearInterval(timer);
      for (const { source, analyzer, silentSink } of analyzers) {
        source.disconnect();
        analyzer.disconnect();
        silentSink.disconnect();
      }
      if (audioContext.state !== "closed") void audioContext.close();
    };
  }, [classStatus, microphoneOn, remoteMedia]);

  useEffect(() => {
    for (const participant of participants) {
      peerProfilesRef.current.set(participant.id, participant);
    }
    setRemoteMedia((current) => current.map((entry) => {
      const participant = peerProfilesRef.current.get(entry.participantId);
      if (!participant) return entry;
      if (entry.kind === "audio") {
        const track = entry.stream.getAudioTracks()[0];
        const permitted = participant.role === "teacher" || participant.micAllowed;
        if (track) track.enabled = permitted && participant.microphoneOn;
      }
      return entry.name === participant.name ? entry : { ...entry, name: participant.name };
    }));
    if (classStatus !== "live") return;
    const self = participants.find((participant) => participant.id === participantIdRef.current);
    if (!self || isTeacher) return;
    const wasAllowed = microphoneAllowedRef.current;
    microphoneAllowedRef.current = self.micAllowed;
    setMicrophoneAllowed(self.micAllowed);
    if (wasAllowed !== self.micAllowed) {
      void setMicrophone(self.micAllowed).catch((reason: unknown) =>
        setError(mediaError(reason, "Your microphone could not be updated.")));
    }
  }, [classStatus, isTeacher, participants, setMicrophone]);

  useEffect(() => {
    if (classStatus !== "live") {
      setMediaState("waiting");
      return;
    }
    let active = true;
    let pollTimer: number | undefined;
    let heartbeatTimer: number | undefined;
    let visibilityHandler: (() => void) | null = null;
    let polling = false;
    let iceConfigurationLogged = false;
    let cursor = 0;
    let lastHeartbeat = 0;
    let presenceRegistered = false;
    let heartbeatInFlight: Promise<void> | null = null;
    let stopReplacedParticipant: (() => void) | null = null;
    const participantId = crypto.randomUUID();
    participantIdRef.current = participantId;
    peerProfilesRef.current.clear();
    pendingCandidatesRef.current.clear();
    remotePeerConnectionIdsRef.current.clear();
    initiatedOffersRef.current.clear();
    logMedia("media participant id assigned", { participantId, sessionId, role });

    const post = (body: Record<string, unknown>, keepalive = false) =>
      requestMediaJson(mediaUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        keepalive,
      });

    const heartbeat = () => {
      if (!active) return Promise.resolve();
      if (heartbeatInFlight) return heartbeatInFlight;
      const action = presenceRegistered ? "heartbeat" : "join";
      const request = post({
        action,
        participantId,
        cameraOn: cameraOnRef.current,
        microphoneOn: microphoneOnRef.current,
        screenOn: screenOnRef.current,
      }).then(() => {
        presenceRegistered = true;
        lastHeartbeat = Date.now();
        logMedia("media presence heartbeat", { action, participantId });
      }).finally(() => {
        heartbeatInFlight = null;
      });
      heartbeatInFlight = request;
      return request;
    };
    heartbeatRef.current = heartbeat;

    const sendSignal = async (
      recipientId: string,
      direction: PeerMediaDirection,
      type: PeerSignalType,
      payload: PeerSignalPayload,
    ) => {
      const signalPayload = { ...payload, direction } as PeerSignalPayload;
      logMedia("signaling message send", {
        senderParticipantId: participantId,
        recipientId,
        direction,
        type,
        peerConnectionId: (signalPayload as { peerConnectionId?: string }).peerConnectionId || null,
        negotiationId: (signalPayload as { negotiationId?: string }).negotiationId || null,
        videoSources: type === "candidate"
          ? undefined
          : (signalPayload as RTCSessionDescriptionInit & { videoSources?: Record<string, VideoTrackSource> }).videoSources,
        payloadLength: type === "candidate"
          ? (signalPayload as RTCIceCandidateInit).candidate?.length || 0
          : (signalPayload as RTCSessionDescriptionInit).sdp?.length || 0,
        candidateType: type === "candidate"
          ? (signalPayload as RTCIceCandidateInit).candidate?.match(/\btyp\s+(\w+)/)?.[1] || "unknown"
          : undefined,
      });
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await post({ action: "signal", participantId, recipientId, type, payload: signalPayload });
          logMedia("signaling message sent", {
            senderParticipantId: participantId,
            recipientId,
            direction,
            type,
            peerConnectionId: (signalPayload as { peerConnectionId?: string }).peerConnectionId || null,
            negotiationId: (signalPayload as { negotiationId?: string }).negotiationId || null,
            attempts: attempt + 1,
          });
          return;
        } catch (reason) {
          if (reason instanceof MediaRequestError && reason.code === "sender_inactive") {
            try {
              await heartbeat();
              logMedia("signaling sender presence restored", {
                senderParticipantId: participantId,
                recipientId,
                direction,
                type,
              });
              continue;
            } catch (heartbeatReason) {
              if (heartbeatReason instanceof MediaRequestError &&
                  heartbeatReason.code === "participant_replaced") {
                stopReplacedParticipant?.();
                return;
              }
              throw heartbeatReason;
            }
          }
          if (reason instanceof MediaRequestError && reason.code === "recipient_inactive") {
            logMedia("stale peer rejected by signaling service", {
              senderParticipantId: participantId,
              recipientId,
              direction,
              type,
              status: reason.status,
            });
            closePeer(recipientId);
            return;
          }
          if (reason instanceof MediaRequestError && reason.code === "participant_replaced") {
            stopReplacedParticipant?.();
            return;
          }
          const retryable = type === "candidate" && reason instanceof MediaRequestError &&
            [502, 503, 504].includes(reason.status);
          logMedia(retryable && attempt < 2 ? "signaling message retrying" : "signaling message send failed", {
            senderParticipantId: participantId,
            recipientId,
            direction,
            type,
            attempt: attempt + 1,
            error: mediaError(reason, "The signaling request failed."),
          });
          if (!retryable || attempt === 2) throw reason;
          await new Promise((resolve) => window.setTimeout(resolve, 300 * (2 ** attempt)));
        }
      }
    };

    const closePeer = (peerId: string, direction?: PeerMediaDirection) => {
      const peers = [...peerConnectionsRef.current.entries()]
        .filter(([, peer]) => peer.participantId === peerId &&
          (!direction || peer.direction === direction));
      for (const [key, peer] of peers) {
        if (peer.statsTimer !== null) window.clearInterval(peer.statsTimer);
        const restartTimer = iceRestartTimersRef.current.get(key);
        if (restartTimer !== undefined) window.clearTimeout(restartTimer);
        peer.connection.close();
        peerConnectionsRef.current.delete(key);
        remoteVideoSourcesRef.current.delete(key);
        iceRestartTimersRef.current.delete(key);
        iceRestartAttemptsRef.current.delete(key);
        previousPeerStatsRef.current.delete(key);
        pendingCandidatesRef.current.delete(key);
        remotePeerConnectionIdsRef.current.delete(key);
        initiatedOffersRef.current.delete(key);
        iceRestartingPeersRef.current.delete(key);
      }
      poorCameraPeersRef.current.delete(peerId);
      if (poorCameraPeersRef.current.size === 0) void setCameraCaptureQuality(false);
      setRemoteMedia((current) => current.filter((entry) => entry.participantId !== peerId));
    };

    stopReplacedParticipant = () => {
      if (!active) return;
      logMedia("participant registration replaced by another tab", { participantId, sessionId, role });
      active = false;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      if (heartbeatTimer !== undefined) window.clearInterval(heartbeatTimer);
      if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
      heartbeatRef.current = null;
      for (const peer of [...peerConnectionsRef.current.values()]) {
        closePeer(peer.participantId, peer.direction);
      }
      peerConnectionsRef.current.clear();
      peerProfilesRef.current.clear();
      setParticipants([]);
      setRemoteMedia([]);
      setMediaState("failed");
      setError("This class is active in another tab. Continue in the most recently opened tab.");
    };

    const createPeer = async (
      participant: Participant,
      direction: PeerMediaDirection,
    ): Promise<PeerConnectionState> => {
      const key = peerConnectionKey(participant.id, direction);
      const existing = peerConnectionsRef.current.get(key);
      if (existing) return existing;
      let camera: MediaStream | null = null;
      let microphone: MediaStream | null = null;
      const localSender = direction === localSendDirection;
      if (localSender) {
        try {
          camera = await ensureCamera();
        } catch (reason) {
          cameraOnRef.current = false;
          setCameraOn(false);
          setCameraError(mediaError(reason, "Camera access is unavailable. You can still listen to the class."));
          logMedia("camera unavailable while creating peer", {
            participantId: participant.id,
            direction,
            error: String(reason),
          });
        }
        try {
          microphone = await ensureMicrophone();
        } catch (reason) {
          logMedia("microphone unavailable while creating peer", {
            participantId: participant.id,
            direction,
            error: String(reason),
          });
        }
      }
      const connection = new RTCPeerConnection({
        iceServers: iceServersRef.current,
        iceTransportPolicy: "all",
      });
      const connectionId = crypto.randomUUID();
      const videoTransceiver = localSender
        ? connection.addTransceiver("video", { direction: "sendonly" })
        : null;
      const screenTransceiver = localSender && direction === "t2s"
        ? connection.addTransceiver("video", { direction: "sendonly" })
        : null;
      const audioTransceiver = localSender
        ? connection.addTransceiver("audio", { direction: "sendonly" })
        : null;
      const currentVideo = localSender && cameraOnRef.current ? camera?.getVideoTracks()[0] || null : null;
      const currentScreen = localSender && direction === "t2s"
        ? screenStreamRef.current?.getVideoTracks()[0] || null
        : null;
      const currentAudio = localSender && (isTeacher || microphoneAllowedRef.current) && microphoneOnRef.current
        ? microphone?.getAudioTracks()[0] || null
        : null;
      logMedia("peer transceivers created", {
        participantId: participant.id,
        direction,
        connectionId,
        transceivers: connection.getTransceivers().map((transceiver) => ({
          kind: transceiver.receiver.track.kind,
          direction: transceiver.direction,
          currentDirection: transceiver.currentDirection,
          mid: transceiver.mid,
          senderTrack: describeTrack(transceiver.sender.track),
          receiverTrack: describeTrack(transceiver.receiver.track),
        })),
        senders: connection.getSenders().map((sender) => ({
          kind: sender.track?.kind || "none",
          track: describeTrack(sender.track),
        })),
        selectedLocalTracks: {
          video: describeTrack(currentVideo),
          screen: describeTrack(currentScreen),
          audio: describeTrack(currentAudio),
        },
        waitingForRemoteOfferTransceivers: !localSender,
      });
      if (videoTransceiver && audioTransceiver) {
        try {
          await videoTransceiver.sender.replaceTrack(currentVideo);
          logMedia("local video track published", { participantId: participant.id, tracks: describeTracks(camera) });
          await setSenderBitrate(videoTransceiver.sender, isTeacher ? 900_000 : 350_000, "camera");
          if (screenTransceiver) {
            await screenTransceiver.sender.replaceTrack(currentScreen);
            logMedia("local screen track published", {
              participantId: participant.id,
              tracks: describeTracks(screenStreamRef.current),
            });
            await setSenderBitrate(screenTransceiver.sender, 1_500_000, "screen");
          }
          await audioTransceiver.sender.replaceTrack(currentAudio);
          await setSenderBitrate(audioTransceiver.sender, 64_000, "microphone");
          logMedia("local audio track published", { participantId: participant.id, tracks: describeTracks(microphone) });
        } catch (reason) {
          logMedia("local track publication failed", {
            participantId: participant.id,
            direction,
            videoTrackId: currentVideo?.id || null,
            screenTrackId: currentScreen?.id || null,
            audioTrackId: currentAudio?.id || null,
            error: mediaError(reason, "A local media track could not be published."),
          });
          throw reason;
        }
        logMedia("tracks published", {
          participantId: participant.id,
          direction,
          video: describeTracks(currentVideo ? new MediaStream([currentVideo]) : null),
          screen: describeTracks(currentScreen ? new MediaStream([currentScreen]) : null),
          audio: describeTracks(currentAudio ? new MediaStream([currentAudio]) : null),
        });
      }
      const peerState: PeerConnectionState = {
        participantId: participant.id,
        direction,
        connectionId,
        pendingNegotiationId: null,
        connection,
        videoSender: videoTransceiver?.sender || null,
        screenSender: screenTransceiver?.sender || null,
        audioSender: audioTransceiver?.sender || null,
        statsTimer: null,
        screenBitrate: 1_500_000,
      };
      peerConnectionsRef.current.set(key, peerState);
      let goodConnectionSamples = 0;
      let currentVideoBitrate = isTeacher ? 900_000 : 350_000;
      connection.onicecandidate = (event) => {
        if (event.candidate && active) {
          logMedia("local ICE candidate gathered", {
            participantId: participant.id,
            direction,
            connectionId,
            type: event.candidate.type,
            protocol: event.candidate.protocol,
          });
          void sendSignal(participant.id, direction, "candidate", {
            ...event.candidate.toJSON(),
            peerConnectionId: connectionId,
          }).catch((reason: unknown) => {
            logMedia("ICE candidate signaling failed", {
              participantId: participant.id,
              direction,
              error: String(reason),
            });
            setError(mediaError(reason, "A live media connection could not be established."));
          });
        }
      };
      const restartFailedPeer = (minimumDelay = 0) => {
        if ((connection.iceConnectionState !== "failed" &&
            connection.iceConnectionState !== "disconnected") ||
            !localSender ||
            iceRestartingPeersRef.current.has(key) ||
            iceRestartTimersRef.current.has(key)) return;
        const attempt = iceRestartAttemptsRef.current.get(key) || 0;
        const delay = Math.max(minimumDelay, Math.min(1000 * (2 ** Math.min(attempt, 4)), 15000));
        setDebugPeerStates((current) => ({
          ...current,
          [participant.id]: {
            connection: connection.connectionState,
            ice: connection.iceConnectionState,
            reconnecting: true,
          },
        }));
        logMedia("ICE reconnect scheduled", {
          participantId: participant.id,
          direction,
          attempt: attempt + 1,
          delay,
        });
        const timer = window.setTimeout(() => {
          iceRestartTimersRef.current.delete(key);
          if (!active || connection.connectionState === "closed") return;
          if (connection.signalingState !== "stable") {
            restartFailedPeer(1000);
            return;
          }
          iceRestartingPeersRef.current.add(key);
          void (async () => {
            try {
              await attachLocalTracks(peerState, participant.id);
              const { videoSender, screenSender } = getPeerSenders(peerState);
              connection.restartIce();
              const negotiationId = crypto.randomUUID();
              peerState.pendingNegotiationId = negotiationId;
              const offer = await connection.createOffer({ iceRestart: true });
              await connection.setLocalDescription(offer);
              if (!connection.localDescription) throw new Error("The browser could not create an ICE restart offer.");
              iceRestartAttemptsRef.current.set(key, attempt + 1);
              logMedia("ICE restart offer created", {
                participantId: participant.id,
                direction,
                connectionId: peerState.connectionId,
                signalingState: connection.signalingState,
                sdpLength: connection.localDescription.sdp?.length || 0,
                sdp: connection.localDescription.sdp,
                mediaSections: describeMediaSections(connection.localDescription.sdp),
                videoSections: describeVideoSections(connection.localDescription.sdp),
              });
              await sendSignal(
                participant.id,
                direction,
                "offer",
                {
                  ...addVideoSourceLabels(
                    connection,
                    videoSender,
                    screenSender,
                    connection.localDescription.toJSON(),
                  ),
                  peerConnectionId: peerState.connectionId,
                  negotiationId,
                },
              );
            } catch (reason) {
              peerState.pendingNegotiationId = null;
              iceRestartingPeersRef.current.delete(key);
              iceRestartAttemptsRef.current.set(key, attempt + 1);
              logMedia("ICE restart failed", {
                participantId: participant.id,
                direction,
                error: mediaError(reason, "The ICE restart failed."),
              });
              setError(mediaError(reason, "The media connection could not restart."));
              restartFailedPeer();
            }
          })();
        }, delay);
        iceRestartTimersRef.current.set(key, timer);
      };
      connection.onsignalingstatechange = () => {
        logMedia("signaling state", {
          participantId: participant.id,
          direction,
          state: connection.signalingState,
          localDescriptionType: connection.localDescription?.type || null,
          remoteDescriptionType: connection.remoteDescription?.type || null,
        });
        if (connection.signalingState === "stable") void restartFailedPeer();
      };
      connection.onicegatheringstatechange = () => logMedia("ICE gathering state", {
        participantId: participant.id,
        direction,
        state: connection.iceGatheringState,
      });
      connection.ontrack = (event) => {
        const profile = peerProfilesRef.current.get(participant.id) || participant;
        logMedia("track subscribed", {
          participantId: participant.id,
          localConnectionId: peerState.connectionId,
          direction,
          remoteConnectionId: remotePeerConnectionIdsRef.current.get(key) || null,
          participantName: profile.name,
          kind: event.track.kind,
          trackId: event.track.id,
          enabled: event.track.enabled,
          muted: event.track.muted,
          readyState: event.track.readyState,
          streams: event.streams.length,
          streamIds: event.streams.map((stream) => stream.id),
          streamTrackCounts: event.streams.map((stream) => ({
            audio: stream.getAudioTracks().length,
            video: stream.getVideoTracks().length,
          })),
          transceiverMid: event.transceiver.mid,
          transceiverDirection: event.transceiver.direction,
        });
        event.track.addEventListener("mute", () => logMedia("remote track muted", {
          participantId: participant.id,
          direction,
          kind: event.track.kind,
          trackId: event.track.id,
        }));
        event.track.addEventListener("unmute", () => logMedia("remote track unmuted", {
          participantId: participant.id,
          direction,
          kind: event.track.kind,
          trackId: event.track.id,
        }));
        event.track.addEventListener("ended", () => logMedia("remote track ended", {
          participantId: participant.id,
          direction,
          kind: event.track.kind,
          trackId: event.track.id,
        }), { once: true });
        const kind = event.track.kind === "video" ? "video" : "audio";
        const labeledSource = event.transceiver.mid
          ? remoteVideoSourcesRef.current.get(key)?.get(event.transceiver.mid)
          : undefined;
        const source = kind === "audio"
          ? "microphone"
          : labeledSource || "camera";
        const sharingTeacherScreen = profile.role === "teacher" &&
          (profile.screenOn || (profile.id === participantIdRef.current && screenOnRef.current));
        const slot = kind === "audio"
          ? "audio-element"
          : ((source === "screen" && profile.role === "teacher") ||
            (profile.role === "teacher" && !sharingTeacherScreen))
            ? "main-stage"
            : "participant-strip";
        logMedia("remote media stored for rendering", {
          participantId: participant.id,
          direction,
          localConnectionId: peerState.connectionId,
          remoteConnectionId: remotePeerConnectionIdsRef.current.get(key) || null,
          kind,
          source,
          sourceLabel: labeledSource ? "signaling-mid" : "missing-label-default-camera",
          slot,
          trackId: event.track.id,
          streamId: event.streams[0]?.id || null,
          transceiverMid: event.transceiver.mid,
          active: !event.track.muted && event.track.readyState === "live",
          track: describeTrack(event.track),
        });
        upsertRemoteMedia(profile, kind, source, event.track);
      };
      connection.onconnectionstatechange = () => {
        if (!active) return;
        if (direction === incomingDirection) {
          setDebugPeerStates((current) => ({
            ...current,
            [participant.id]: {
              connection: connection.connectionState,
              ice: connection.iceConnectionState,
              reconnecting: connection.connectionState === "disconnected" ||
                connection.connectionState === "failed" ||
                iceRestartingPeersRef.current.has(key),
            },
          }));
        }
        logMedia("peer connection state", {
          participantId: participant.id,
          direction,
          localConnectionId: peerState.connectionId,
          remoteConnectionId: remotePeerConnectionIdsRef.current.get(key) || null,
          connectionState: connection.connectionState,
          iceConnectionState: connection.iceConnectionState,
        });
        if (connection.connectionState === "connected") {
          iceRestartAttemptsRef.current.delete(key);
          iceRestartingPeersRef.current.delete(key);
          if (direction === incomingDirection) {
            setDebugPeerStates((current) => ({
              ...current,
              [participant.id]: { connection: "connected", ice: connection.iceConnectionState, reconnecting: false },
            }));
            void logSelectedCandidatePair(connection, participant.id).then((pair) => {
              if (pair) setDebugCandidatePairs((current) => ({ ...current, [participant.id]: pair }));
            });
          }
          if (peerState.statsTimer === null) {
            const logRtpStats = async () => {
              if (!active || connection.connectionState !== "connected") return;
              try {
                const stats = await connection.getStats();
                const reports = [...stats.values()];
                const inboundReports = reports.filter((report) => report.type === "inbound-rtp") as Array<RTCStats & {
                  kind?: string;
                  mediaType?: string;
                  packetsReceived?: number;
                  packetsLost?: number;
                  frameWidth?: number;
                  frameHeight?: number;
                }>;
                const remoteInboundReports = reports.filter((report) =>
                  report.type === "remote-inbound-rtp") as Array<RTCStats & {
                    packetsSent?: number;
                    packetsLost?: number;
                    fractionLost?: number;
                    roundTripTime?: number;
                  }>;
                const outboundVideo = reports.find((report) =>
                  report.type === "outbound-rtp" &&
                  ((report as RTCStats & { kind?: string; mediaType?: string }).kind === "video" ||
                    (report as RTCStats & { mediaType?: string }).mediaType === "video")) as (RTCStats & {
                      bytesSent?: number;
                      frameWidth?: number;
                      frameHeight?: number;
                    }) | undefined;
                const bytesSent = outboundVideo?.bytesSent || 0;
                const now = Date.now();
                const previous = previousPeerStatsRef.current.get(key);
                const elapsedSeconds = previous ? (now - previous.at) / 1000 : 0;
                const videoBitrateKbps = previous && elapsedSeconds > 0
                  ? Math.max(0, Math.round(((bytesSent - previous.bytesSent) * 8) / elapsedSeconds / 1000))
                  : null;
                const receivedPackets = inboundReports.reduce((total, report) => total + (report.packetsReceived || 0), 0);
                const lostPackets = inboundReports.reduce((total, report) => total + (report.packetsLost || 0), 0);
                const sentPackets = remoteInboundReports.reduce((total, report) => total + (report.packetsSent || 0), 0);
                const outboundLostPackets = remoteInboundReports.reduce((total, report) => total + (report.packetsLost || 0), 0);
                const currentPacketsReceived = remoteInboundReports.length ? sentPackets : receivedPackets;
                const currentPacketsLost = remoteInboundReports.length ? outboundLostPackets : lostPackets;
                const packetsReceivedDelta = previous
                  ? Math.max(0, currentPacketsReceived - previous.packetsReceived)
                  : 0;
                const packetsLostDelta = previous
                  ? Math.max(0, currentPacketsLost - previous.packetsLost)
                  : 0;
                previousPeerStatsRef.current.set(key, {
                  at: now,
                  bytesSent,
                  packetsReceived: currentPacketsReceived,
                  packetsLost: currentPacketsLost,
                });
                const packetLossPercent = remoteInboundReports.some((report) => report.fractionLost !== undefined)
                  ? Math.round((remoteInboundReports.reduce((total, report) =>
                    total + (report.fractionLost || 0), 0) / remoteInboundReports.length) * 1000) / 10
                  : previous && packetsReceivedDelta + packetsLostDelta > 0
                    ? Math.round((packetsLostDelta / (packetsReceivedDelta + packetsLostDelta)) * 1000) / 10
                    : null;
                const selectedPair = reports.find((report) =>
                  report.type === "candidate-pair" &&
                  (report as RTCIceCandidatePairStats).nominated &&
                  (report as RTCIceCandidatePairStats).state === "succeeded") as (RTCStats & {
                    currentRoundTripTime?: number;
                  }) | undefined;
                const rttSeconds = selectedPair?.currentRoundTripTime ??
                  remoteInboundReports.find((report) => report.roundTripTime !== undefined)?.roundTripTime;
                const roundTripMs = rttSeconds === undefined ? null : Math.round(rttSeconds * 1000);
                const videoInbound = inboundReports.find((report) => report.kind === "video" || report.mediaType === "video");
                const resolution = outboundVideo?.frameWidth && outboundVideo.frameHeight
                  ? `${outboundVideo.frameWidth}x${outboundVideo.frameHeight}`
                  : videoInbound?.frameWidth && videoInbound.frameHeight
                    ? `${videoInbound.frameWidth}x${videoInbound.frameHeight}`
                    : "unavailable";
                const poorConnection = (roundTripMs !== null && roundTripMs > 600) ||
                  (packetLossPercent !== null && packetLossPercent >= 5);
                const quality = { roundTripMs, packetLossPercent, videoBitrateKbps, resolution, poorConnection };
                if (direction === incomingDirection) {
                  setDebugPeerQuality((current) => ({ ...current, [participant.id]: quality }));
                }
                const senderTrack = peerState.videoSender?.track || null;
                if (roundTripMs !== null || packetLossPercent !== null) {
                  if (!isTeacher && direction === "s2t") {
                    if (poorConnection) {
                      poorCameraPeersRef.current.add(participant.id);
                      void setCameraCaptureQuality(true);
                    } else {
                      poorCameraPeersRef.current.delete(participant.id);
                      if (poorCameraPeersRef.current.size === 0) void setCameraCaptureQuality(false);
                    }
                  }
                  if (poorConnection) {
                    goodConnectionSamples = 0;
                    if (peerState.screenSender && peerState.screenBitrate !== 500_000) {
                      peerState.screenBitrate = 500_000;
                      if (peerState.screenSender) {
                        void setSenderBitrate(peerState.screenSender, peerState.screenBitrate, "screen");
                      }
                    }
                    if (!isTeacher && direction === "s2t" && currentVideoBitrate !== 180_000) {
                      currentVideoBitrate = 180_000;
                      if (peerState.videoSender) {
                        void setSenderBitrate(peerState.videoSender, currentVideoBitrate, "student camera");
                      }
                    }
                  } else {
                    goodConnectionSamples += 1;
                    if (goodConnectionSamples >= 2) {
                      if (peerState.screenSender && peerState.screenBitrate !== 1_500_000) {
                        peerState.screenBitrate = 1_500_000;
                        if (peerState.screenSender) {
                          void setSenderBitrate(peerState.screenSender, peerState.screenBitrate, "screen");
                        }
                      }
                      if (!isTeacher && direction === "s2t" && currentVideoBitrate !== 350_000) {
                        currentVideoBitrate = 350_000;
                        if (peerState.videoSender) {
                          void setSenderBitrate(peerState.videoSender, currentVideoBitrate, "student camera");
                        }
                      }
                    }
                  }
                }
                if (poorConnection) {
                  logMedia("poor peer connection", { participantId: participant.id, direction, ...quality });
                }
                logMedia("peer RTP media stats", {
                  localParticipantId: participantIdRef.current,
                  participantId: participant.id,
                  direction,
                  localConnectionId: peerState.connectionId,
                  remoteConnectionId: remotePeerConnectionIdsRef.current.get(key) || null,
                  role: isTeacher ? "teacher" : "learner",
                  connectionState: connection.connectionState,
                  signalingState: connection.signalingState,
                  videoSenderTrack: senderTrack
                    ? {
                        id: senderTrack.id,
                        readyState: senderTrack.readyState,
                        enabled: senderTrack.enabled,
                        muted: senderTrack.muted,
                      }
                    : null,
                  quality,
                  media: reports
                    .filter((report) => report.type === "inbound-rtp" || report.type === "outbound-rtp")
                    .map((report) => {
                      const rtp = report as RTCStats & {
                        kind?: string;
                        mediaType?: string;
                        trackIdentifier?: string;
                        mid?: string;
                        bytesReceived?: number;
                        bytesSent?: number;
                        framesDecoded?: number;
                        framesEncoded?: number;
                        framesReceived?: number;
                      };
                      return {
                        direction: report.type,
                        kind: rtp.kind || rtp.mediaType || "unknown",
                        trackId: rtp.trackIdentifier || null,
                        mid: rtp.mid || null,
                        bytesSent: rtp.bytesSent ?? null,
                        bytesReceived: rtp.bytesReceived ?? null,
                        framesEncoded: rtp.framesEncoded ?? null,
                        framesDecoded: rtp.framesDecoded ?? null,
                        framesReceived: rtp.framesReceived ?? null,
                      };
                    }),
                });
              } catch (reason) {
                logMedia("peer RTP stats failed", {
                  participantId: participant.id,
                  direction,
                  error: String(reason),
                });
              }
            };
            void logRtpStats();
            peerState.statsTimer = window.setInterval(() => void logRtpStats(), 5000);
          }
        }
        if (connection.connectionState === "connected") {
          iceRestartingPeersRef.current.delete(key);
          setMediaState("connected");
          setError("");
        } else if (connection.connectionState === "failed") {
          setMediaState("failed");
          setError("A participant connection failed. This network may require a TURN relay.");
        }
      };
      connection.oniceconnectionstatechange = () => {
        if (direction === incomingDirection) {
          setDebugPeerStates((current) => ({
            ...current,
            [participant.id]: {
              connection: connection.connectionState,
              ice: connection.iceConnectionState,
              reconnecting: connection.iceConnectionState === "disconnected" ||
                connection.iceConnectionState === "failed" ||
                iceRestartingPeersRef.current.has(key),
            },
          }));
        }
        logMedia("ICE connection state", {
          participantId: participant.id,
          direction,
          state: connection.iceConnectionState,
          gatheringState: connection.iceGatheringState,
        });
        if (direction === incomingDirection &&
            (connection.iceConnectionState === "connected" ||
              connection.iceConnectionState === "completed")) {
          void logSelectedCandidatePair(connection, participant.id).then((pair) => {
            if (pair) setDebugCandidatePairs((current) => ({ ...current, [participant.id]: pair }));
          });
        }
        if (connection.iceConnectionState === "failed") {
          const hasTurnRelay = iceServersRef.current.some((server) =>
            (Array.isArray(server.urls) ? server.urls : [server.urls])
              .some((url) => /^turns?:/i.test(url)));
          setError(hasTurnRelay
            ? "The media connection failed. Check the relay service and network access."
            : "The media connection failed. A configured TURN relay is required on some mobile and restricted networks.");
          void restartFailedPeer();
        } else if (connection.iceConnectionState === "disconnected") {
          void restartFailedPeer(3000);
        } else if (connection.iceConnectionState === "connected" ||
            connection.iceConnectionState === "completed") {
          iceRestartAttemptsRef.current.delete(key);
          iceRestartingPeersRef.current.delete(key);
        }
      };
      logMedia("peer connection created", {
        participantId: participant.id,
        direction,
        connectionId,
        iceServerCount: iceServersRef.current.length,
        hasTurnRelay: iceServersRef.current.some((server) =>
          (Array.isArray(server.urls) ? server.urls : [server.urls])
            .some((url) => /^turns?:/i.test(url))),
      });
      return peerState;
    };

    const attachLocalTracks = async (peerState: PeerConnectionState, remoteParticipantId: string) => {
      if (peerState.direction !== localSendDirection) {
        throw new Error("Local tracks cannot be attached to a receive-only connection.");
      }
      const { videoSender, screenSender, audioSender } = getPeerSenders(peerState);
      let cameraTrack = cameraOnRef.current
        ? cameraStreamRef.current?.getVideoTracks()[0] || null
        : null;
      if (cameraOnRef.current && cameraTrack?.readyState !== "live") {
        const camera = await ensureCamera();
        cameraTrack = camera.getVideoTracks()[0] || null;
      }
      const canPublishAudio = (isTeacher || microphoneAllowedRef.current) && microphoneOnRef.current;
      let microphoneTrack = microphoneStreamRef.current?.getAudioTracks()[0] || null;
      if (canPublishAudio && microphoneTrack?.readyState !== "live") {
        const microphone = await ensureMicrophone();
        microphoneTrack = microphone.getAudioTracks()[0] || null;
      }
      if (microphoneTrack) microphoneTrack.enabled = canPublishAudio;
      const screenTrack = screenStreamRef.current?.getVideoTracks()[0] || null;
      await Promise.all([
        videoSender.replaceTrack(cameraTrack?.readyState === "live" ? cameraTrack : null),
        audioSender.replaceTrack(canPublishAudio ? microphoneTrack : null),
        screenSender?.replaceTrack(screenTrack?.readyState === "live" ? screenTrack : null),
      ]);
      logMedia("peer local senders verified", {
        localParticipantId: participantId,
        participantId: remoteParticipantId,
        direction: peerState.direction,
        connectionId: peerState.connectionId,
        senders: peerState.connection.getSenders().map((sender) => ({
          kind: sender.track?.kind || "none",
          trackId: sender.track?.id || null,
          readyState: sender.track?.readyState || null,
          enabled: sender.track?.enabled ?? null,
          muted: sender.track?.muted ?? null,
        })),
      });
    };

    const startOffer = async (participant: Participant, direction: PeerMediaDirection) => {
      const expectedRemoteRole = isTeacher ? "student" : "teacher";
      const key = peerConnectionKey(participant.id, direction);
      if (!active || direction !== localSendDirection || participant.role !== expectedRemoteRole ||
          initiatedOffersRef.current.has(key)) return;
      initiatedOffersRef.current.add(key);
      try {
        const peerState = await createPeer(participant, direction);
        await attachLocalTracks(peerState, participant.id);
        const { videoSender, screenSender } = getPeerSenders(peerState);
        const { connection } = peerState;
        const negotiationId = crypto.randomUUID();
        peerState.pendingNegotiationId = negotiationId;
        logMedia("offer creation started", {
          participantId: participant.id,
          direction,
          connectionId: peerState.connectionId,
          signalingState: connection.signalingState,
          transceivers: connection.getTransceivers().map((transceiver) => ({
            kind: transceiver.receiver.track.kind,
            direction: transceiver.direction,
            currentDirection: transceiver.currentDirection,
            senderTrack: describeTrack(transceiver.sender.track),
            receiverTrack: describeTrack(transceiver.receiver.track),
          })),
          senders: connection.getSenders().map((sender) => ({
            kind: sender.track?.kind || "none",
            track: describeTrack(sender.track),
          })),
        });
        const offer = await connection.createOffer();
        await connection.setLocalDescription(offer);
        if (!connection.localDescription) throw new Error("The browser could not create a media offer.");
        logMedia("offer created", {
          participantId: participant.id,
          direction,
          connectionId: peerState.connectionId,
          sdpLength: connection.localDescription.sdp?.length || 0,
          sdp: connection.localDescription.sdp,
          mediaSections: describeMediaSections(connection.localDescription.sdp),
          signalingState: connection.signalingState,
          videoSections: describeVideoSections(connection.localDescription.sdp),
        });
        await sendSignal(
          participant.id,
          direction,
          "offer",
          {
            ...addVideoSourceLabels(
              connection,
              videoSender,
              screenSender,
              connection.localDescription.toJSON(),
            ),
            peerConnectionId: peerState.connectionId,
            negotiationId,
          },
        );
      } catch (reason) {
        const peerState = peerConnectionsRef.current.get(key);
        if (peerState) peerState.pendingNegotiationId = null;
        initiatedOffersRef.current.delete(key);
        throw reason;
      }
    };

    const flushCandidates = async (
      peerId: string,
      direction: PeerMediaDirection,
      connection: RTCPeerConnection,
    ) => {
      const key = peerConnectionKey(peerId, direction);
      const pending = pendingCandidatesRef.current.get(key) || [];
      const remoteConnectionId = remotePeerConnectionIdsRef.current.get(key);
      const applicable = pending.filter((entry) =>
        !entry.peerConnectionId || entry.peerConnectionId === remoteConnectionId);
      const deferred = pending.filter((entry) =>
        entry.peerConnectionId && entry.peerConnectionId !== remoteConnectionId);
      if (deferred.length) pendingCandidatesRef.current.set(key, deferred);
      else pendingCandidatesRef.current.delete(key);
      logMedia("queued ICE candidates flushed", {
        participantId: peerId,
        direction,
        count: applicable.length,
        deferredCandidateCount: deferred.length,
        remoteConnectionId: remoteConnectionId || null,
        signalingState: connection.signalingState,
      });
      for (const entry of applicable) await connection.addIceCandidate(entry.candidate);
    };

    const receiveSignal = async (signal: PeerSignal) => {
      if (!active) return;
      const participant = peerProfilesRef.current.get(signal.fromParticipantId);
      if (!participant) return;
      const payload = signal.payload;
      const direction = (payload as { direction?: unknown }).direction;
      if (direction !== "t2s" && direction !== "s2t") {
        logMedia("signaling message ignored because its direction is missing or invalid", {
          participantId: participant.id,
          type: signal.type,
          direction,
        });
        return;
      }
      const peerDirection = direction as PeerMediaDirection;
      const key = peerConnectionKey(participant.id, peerDirection);
      const expectedRemoteRole = isTeacher ? "student" : "teacher";
      if (participant.role !== expectedRemoteRole ||
          (signal.type === "offer" && peerDirection !== incomingDirection) ||
          (signal.type === "answer" && peerDirection !== localSendDirection)) {
        logMedia("signaling message ignored because its direction does not match the peer", {
          participantId: participant.id,
          type: signal.type,
          direction: peerDirection,
          localRole: isTeacher ? "teacher" : "student",
          remoteRole: participant.role,
        });
        return;
      }
      const remoteConnectionId = typeof (payload as { peerConnectionId?: unknown }).peerConnectionId === "string"
        ? (payload as { peerConnectionId: string }).peerConnectionId
        : undefined;
      const negotiationId = typeof (payload as { negotiationId?: unknown }).negotiationId === "string"
        ? (payload as { negotiationId: string }).negotiationId
        : undefined;
      const knownRemoteConnectionId = remotePeerConnectionIdsRef.current.get(key);
      let peerState = peerConnectionsRef.current.get(key);

      if (signal.type === "answer" &&
          peerState?.connection.signalingState !== "have-local-offer") {
        logMedia("unsolicited or stale answer ignored", {
          participantId: participant.id,
          direction: peerDirection,
          remoteConnectionId: remoteConnectionId || null,
          negotiationId: negotiationId || null,
          pendingNegotiationId: peerState?.pendingNegotiationId || null,
          signalingState: peerState?.connection.signalingState || "no-peer",
        });
        return;
      }

      if (signal.type === "candidate" && remoteConnectionId &&
          (knownRemoteConnectionId !== remoteConnectionId ||
            (!knownRemoteConnectionId && peerState?.connection.remoteDescription))) {
        const pending = pendingCandidatesRef.current.get(key) || [];
        pending.push({ candidate: payload as RTCIceCandidateInit, peerConnectionId: remoteConnectionId });
        if (pending.length > 128) pending.splice(0, pending.length - 128);
        pendingCandidatesRef.current.set(key, pending);
        logMedia("ICE candidate queued for peer generation", {
          participantId: participant.id,
          direction: peerDirection,
          remoteConnectionId,
          knownRemoteConnectionId,
          queueLength: pending.length,
        });
        return;
      }

      if (signal.type === "candidate" && !peerState) {
        const pending = pendingCandidatesRef.current.get(key) || [];
        pending.push({ candidate: payload as RTCIceCandidateInit, peerConnectionId: remoteConnectionId });
        if (pending.length > 128) pending.splice(0, pending.length - 128);
        pendingCandidatesRef.current.set(key, pending);
        logMedia("remote ICE candidate queued until offer", {
          participantId: participant.id,
          direction: peerDirection,
          remoteConnectionId: remoteConnectionId || null,
          queueLength: pending.length,
        });
        return;
      }

      if (signal.type === "answer" && remoteConnectionId && knownRemoteConnectionId &&
          remoteConnectionId !== knownRemoteConnectionId &&
          (peerState?.connection.signalingState !== "have-local-offer" ||
            !negotiationId || peerState.pendingNegotiationId !== negotiationId)) {
        logMedia("stale peer-generation answer ignored", {
          participantId: participant.id,
          direction: peerDirection,
          remoteConnectionId,
          knownRemoteConnectionId,
          negotiationId: negotiationId || null,
          pendingNegotiationId: peerState?.pendingNegotiationId || null,
          signalingState: peerState?.connection.signalingState || "no-peer",
        });
        return;
      }

      if (signal.type === "answer" && negotiationId &&
          peerState?.pendingNegotiationId !== negotiationId) {
        logMedia("stale negotiation answer ignored", {
          participantId: participant.id,
          direction: peerDirection,
          remoteConnectionId: remoteConnectionId || null,
          negotiationId,
          pendingNegotiationId: peerState?.pendingNegotiationId || null,
          signalingState: peerState?.connection.signalingState || "no-peer",
        });
        return;
      }

      const remoteGenerationChanged = Boolean(remoteConnectionId &&
        (knownRemoteConnectionId
          ? remoteConnectionId !== knownRemoteConnectionId
          : peerState?.connection.remoteDescription));
      if (signal.type === "offer" && remoteConnectionId && remoteGenerationChanged &&
          peerState?.connection.signalingState === "stable") {
        const pending = pendingCandidatesRef.current.get(key) || [];
        const matchingCandidates = pending.filter((entry) => entry.peerConnectionId === remoteConnectionId);
        closePeer(participant.id, peerDirection);
        if (matchingCandidates.length) pendingCandidatesRef.current.set(key, matchingCandidates);
        remotePeerConnectionIdsRef.current.set(key, remoteConnectionId);
        logMedia("peer connection generation replaced", {
          participantId: participant.id,
          direction: peerDirection,
          previousRemoteConnectionId: knownRemoteConnectionId,
          remoteConnectionId,
          queuedCandidateCount: matchingCandidates.length,
        });
        peerState = undefined;
      }

      peerState = peerState || await createPeer(participant, peerDirection);
      const { connection } = peerState;
      logMedia("signaling message received", {
        participantId: participant.id,
        direction: peerDirection,
        localConnectionId: peerState.connectionId,
        remoteConnectionId: remoteConnectionId || null,
        negotiationId: negotiationId || null,
        type: signal.type,
        signalingState: connection.signalingState,
        localDescriptionType: connection.localDescription?.type || null,
        remoteDescriptionType: connection.remoteDescription?.type || null,
        candidateType: signal.type === "candidate"
          ? (payload as RTCIceCandidateInit).candidate?.match(/\btyp\s+(\w+)/)?.[1] || "unknown"
          : undefined,
      });
      if (signal.type === "candidate") {
        const candidate = payload as RTCIceCandidateInit;
        if (connection.remoteDescription) {
          await connection.addIceCandidate(candidate);
          logMedia("remote ICE candidate applied", {
            participantId: participant.id,
            localConnectionId: peerState.connectionId,
            remoteConnectionId: remoteConnectionId || null,
            signalingState: connection.signalingState,
          });
        } else {
          const pending = pendingCandidatesRef.current.get(key) || [];
          pending.push({ candidate, peerConnectionId: remoteConnectionId });
          if (pending.length > 128) pending.splice(0, pending.length - 128);
          pendingCandidatesRef.current.set(key, pending);
          logMedia("remote ICE candidate queued", {
            participantId: participant.id,
            direction: peerDirection,
            localConnectionId: peerState.connectionId,
            remoteConnectionId: remoteConnectionId || null,
            queueLength: pending.length,
          });
        }
        return;
      }
      const { videoSources, ...description } = payload as RTCSessionDescriptionInit & {
        videoSources?: Record<string, VideoTrackSource>;
      };
      if (videoSources) {
        remoteVideoSourcesRef.current.set(key, new Map(Object.entries(videoSources)));
        logMedia("remote video source labels received", {
          participantId: participant.id,
          direction: peerDirection,
          videoSources,
        });
      }
      if (signal.type === "offer") {
        const collision = connection.signalingState !== "stable";
        const polite = true;
        logMedia("remote offer negotiation", {
          participantId: participant.id,
          direction: peerDirection,
          localConnectionId: peerState.connectionId,
          remoteConnectionId: remoteConnectionId || null,
          negotiationId: negotiationId || null,
          collision,
          polite,
          signalingState: connection.signalingState,
          sdpLength: description.sdp?.length || 0,
          sdp: description.sdp,
          mediaSections: describeMediaSections(description.sdp),
          videoSections: describeVideoSections(description.sdp),
        });
        if (collision && !polite) return;
        if (collision) {
          await connection.setLocalDescription({ type: "rollback" });
        }
        peerState.pendingNegotiationId = null;
        if (remoteConnectionId) remotePeerConnectionIdsRef.current.set(key, remoteConnectionId);
        if (connection.iceConnectionState === "failed") {
          iceRestartingPeersRef.current.add(key);
        }
        await connection.setRemoteDescription(description);
        const remoteMediaSections = describeMediaSections(connection.remoteDescription?.sdp);
        const rejectedMediaSections = remoteMediaSections.filter((section) => section.portZero);
        if (rejectedMediaSections.length) {
          logMedia("remote offer rejected media sections", {
            participantId: participant.id,
            direction: peerDirection,
            remoteConnectionId: remoteConnectionId || null,
            sections: rejectedMediaSections,
          });
          throw new Error("The remote offer contains a rejected media section.");
        }
        const transceivers = connection.getTransceivers();
        const videoTransceivers = transceivers.filter((transceiver) =>
          transceiver.receiver.track.kind === "video");
        const audioTransceiver = transceivers.find((transceiver) =>
          transceiver.receiver.track.kind === "audio");
        const cameraTransceiver = videoTransceivers.find((transceiver) =>
          transceiver.mid && videoSources?.[transceiver.mid] === "camera") || videoTransceivers[0];
        const screenTransceiver = peerDirection === "t2s"
          ? videoTransceivers.find((transceiver) =>
              transceiver !== cameraTransceiver &&
              transceiver.mid && videoSources?.[transceiver.mid] === "screen") ||
            videoTransceivers.find((transceiver) => transceiver !== cameraTransceiver)
          : null;
        if (!cameraTransceiver || (peerDirection === "t2s" && !screenTransceiver) || !audioTransceiver) {
          throw new Error("The remote offer is missing a required audio or video transceiver.");
        }
        for (const transceiver of connection.getTransceivers()) {
          if (transceiver.receiver.track.kind === "audio" || transceiver.receiver.track.kind === "video") {
            transceiver.direction = "recvonly";
          }
        }
        logMedia("remote offer applied", {
          participantId: participant.id,
          direction: peerDirection,
          localConnectionId: peerState.connectionId,
          remoteConnectionId: remoteConnectionId || null,
          signalingState: connection.signalingState,
          sdp: connection.remoteDescription?.sdp,
          mediaSections: describeMediaSections(connection.remoteDescription?.sdp),
          videoSections: describeVideoSections(connection.remoteDescription?.sdp),
          transceivers: connection.getTransceivers().map((transceiver) => ({
            kind: transceiver.receiver.track.kind,
            direction: transceiver.direction,
            currentDirection: transceiver.currentDirection,
            senderTrack: describeTrack(transceiver.sender.track),
            receiverTrack: describeTrack(transceiver.receiver.track),
          })),
        });
        await flushCandidates(participant.id, peerDirection, connection);
        const answer = await connection.createAnswer();
        await connection.setLocalDescription(answer);
        if (!connection.localDescription) throw new Error("The browser could not create a media answer.");
        logMedia("answer created", {
          participantId: participant.id,
          direction: peerDirection,
          localConnectionId: peerState.connectionId,
          sdpLength: connection.localDescription.sdp?.length || 0,
          sdp: connection.localDescription.sdp,
          signalingState: connection.signalingState,
          mediaSections: describeMediaSections(connection.localDescription.sdp),
          videoSections: describeVideoSections(connection.localDescription.sdp),
          transceivers: connection.getTransceivers().map((transceiver) => ({
            kind: transceiver.receiver.track.kind,
            mid: transceiver.mid,
            direction: transceiver.direction,
            currentDirection: transceiver.currentDirection,
            senderTrack: describeTrack(transceiver.sender.track),
            receiverTrack: describeTrack(transceiver.receiver.track),
          })),
        });
        await sendSignal(
          participant.id,
          peerDirection,
          "answer",
          {
            ...connection.localDescription.toJSON(),
            peerConnectionId: peerState.connectionId,
            negotiationId,
          },
        );
      } else {
        if (remoteConnectionId) remotePeerConnectionIdsRef.current.set(key, remoteConnectionId);
        await connection.setRemoteDescription(description);
        logMedia("remote answer applied", {
          participantId: participant.id,
          direction: peerDirection,
          localConnectionId: peerState.connectionId,
          remoteConnectionId: remoteConnectionId || null,
          signalingState: connection.signalingState,
          sdpLength: description.sdp?.length || 0,
          sdp: connection.remoteDescription?.sdp,
          mediaSections: describeMediaSections(connection.remoteDescription?.sdp),
          videoSections: describeVideoSections(connection.remoteDescription?.sdp),
        });
        await flushCandidates(participant.id, peerDirection, connection);
        peerState.pendingNegotiationId = null;
      }
    };

    const poll = async () => {
      if (!active || polling) return;
      polling = true;
      try {
        if (Date.now() - lastHeartbeat >= 5000) await heartbeat();
        const query = new URLSearchParams({ participantId, after: String(cursor) });
        const result = await requestMediaJson<PeerMediaResponse>(`${mediaUrl}?${query.toString()}`);
        if (!active) return;
        iceServersRef.current = result.iceServers;
        if (!iceConfigurationLogged) {
          const hasTurnRelay = result.turnConfigured ?? result.iceServers.some((server) =>
            (Array.isArray(server.urls) ? server.urls : [server.urls])
              .some((url) => /^turns?:/i.test(url)));
          logMedia("ICE configuration received", {
            serverCount: result.iceServers.length,
            hasTurnRelay,
            warning: hasTurnRelay ? null : "Connection may fail on some networks; TURN is not configured.",
            secureContext: window.isSecureContext,
            pageProtocol: window.location.protocol,
          });
          if (!hasTurnRelay) {
            logMedia("TURN not configured", { warning: "Connection may fail on some networks." });
            console.warn("[live-class-media] TURN is not configured; some networks may not connect.");
          }
          setDebugIceConfig({ secureContext: window.isSecureContext, hasTurnRelay });
          iceConfigurationLogged = true;
        }
        const nextProfiles = new Map(result.participants.map((participant) => [participant.id, participant]));
        peerProfilesRef.current = nextProfiles;
        setParticipants(result.participants);
        logMedia("media participants refreshed", {
          localParticipantId: participantId,
          participantIds: result.participants.map((participant) => participant.id),
        });
        const permissionSnapshot = JSON.stringify({
          localRole: role,
          participants: result.participants.map((participant) => ({
            id: participant.id,
            role: participant.role,
            canPublishVideo: true,
            canPublishAudio: participant.role === "teacher" || participant.micAllowed,
            canSubscribe: participant.id !== participantId,
            microphoneAllowed: participant.micAllowed,
          })),
          permissionSource: "session authorization and server-enforced microphone allowance; no media token is used",
        });
        if (permissionSnapshotRef.current !== permissionSnapshot) {
          permissionSnapshotRef.current = permissionSnapshot;
          logMedia("media permissions", JSON.parse(permissionSnapshot) as Record<string, unknown>);
        }
        const activePeerIds = new Set(
          result.participants.filter((participant) => participant.id !== participantId).map((participant) => participant.id),
        );
        const inactivePeerIds = new Set(
          [...peerConnectionsRef.current.values()]
            .map((peer) => peer.participantId)
            .filter((peerId) => !activePeerIds.has(peerId)),
        );
        for (const peerId of inactivePeerIds) {
          closePeer(peerId);
        }
        for (const participant of result.participants) {
          if (!active) return;
          if (participant.id !== participantId) await startOffer(participant, localSendDirection);
        }
        for (const signal of result.signals) await receiveSignal(signal);
        if (!active) return;
        cursor = result.cursor;
        const hasConnectedPeer = [...peerConnectionsRef.current.values()]
          .some((peer) => peer.connection.connectionState === "connected");
        if (hasConnectedPeer) setMediaState("connected");
        else if (result.participants.length > 1) setMediaState("connecting");
        else setMediaState("waiting");
        setError("");
      } catch (reason) {
        if (reason instanceof MediaRequestError && reason.code === "participant_replaced") {
          stopReplacedParticipant?.();
        } else if (active) {
          logMedia("peer media poll or signaling failed", { error: mediaError(reason, "Unknown media failure.") });
          setMediaState("failed");
          setError(mediaError(reason, "Live video could not connect. Retry by rejoining the class."));
        }
      } finally {
        polling = false;
        if (active) pollTimer = window.setTimeout(() => void poll(), 1200);
      }
    };

    visibilityHandler = () => {
      if (!active || document.visibilityState !== "visible") return;
      lastHeartbeat = 0;
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      pollTimer = window.setTimeout(() => void poll(), 0);
    };
    document.addEventListener("visibilitychange", visibilityHandler);
    heartbeatTimer = window.setInterval(() => {
      if (!active || Date.now() - lastHeartbeat < 5000) return;
      void heartbeat().catch((reason: unknown) => {
        if (reason instanceof MediaRequestError && reason.code === "participant_replaced") {
          stopReplacedParticipant?.();
          return;
        }
        logMedia("media presence heartbeat failed", {
          participantId,
          error: mediaError(reason, "The media presence update failed."),
        });
      });
    }, 5000);

    setMediaState("connecting");
    setError("");
    void ensureCamera()
      .catch((reason: unknown) => {
        if (!active) return;
        cameraOnRef.current = false;
        setCameraOn(false);
        setCameraError(mediaError(reason, "Camera access is unavailable. You can still listen to the class."));
      })
      .then(async () => {
        try {
          const stream = await ensureMicrophone();
          if (isTeacher) {
            const track = stream.getAudioTracks()[0];
            if (track) track.enabled = true;
            microphoneOnRef.current = true;
            setMicrophoneOn(true);
          }
        } catch (reason) {
          if (active) setError(mediaError(reason, "Microphone access is unavailable. You can still watch the class."));
        }
        if (active) void poll();
      });

    return () => {
      active = false;
      if (visibilityHandler) document.removeEventListener("visibilitychange", visibilityHandler);
      if (heartbeatTimer !== undefined) window.clearInterval(heartbeatTimer);
      if (pollTimer !== undefined) window.clearTimeout(pollTimer);
      heartbeatRef.current = null;
      for (const peer of [...peerConnectionsRef.current.values()]) {
        closePeer(peer.participantId, peer.direction);
      }
      peerConnectionsRef.current.clear();
      peerProfilesRef.current.clear();
      setParticipants([]);
      setRemoteMedia([]);
      const leaveBody = JSON.stringify({ action: "leave", participantId });
      void fetch(mediaUrl, {
        method: "POST",
        credentials: "same-origin",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: leaveBody,
      }).catch(() => undefined);
      microphoneAllowedRef.current = isTeacher;
      microphoneOnRef.current = false;
      setMicrophoneOn(false);
      screenOnRef.current = false;
      setScreenOn(false);
    };
  }, [classStatus, ensureCamera, ensureMicrophone, isTeacher, mediaUrl, setCameraCaptureQuality, upsertRemoteMedia]);

  const updateCamera = async (enabled: boolean) => {
    try {
      const currentTrack = cameraStreamRef.current?.getVideoTracks()[0];
      const stream = enabled ? await ensureCamera() : cameraStreamRef.current;
      const track = stream?.getVideoTracks()[0] || currentTrack;
      if (enabled && !track) throw new Error("No camera was found.");
      if (track) track.enabled = enabled;
      try {
        await Promise.all([...peerConnectionsRef.current.values()]
          .filter((peer) => peer.direction === localSendDirection)
          .map((peer) => peer.videoSender?.replaceTrack(enabled ? track || null : null)));
      } catch (reason) {
        logMedia("local video track publication failed", {
          action: enabled ? "enable" : "disable",
          tracks: describeTracks(track ? new MediaStream([track]) : null),
          error: mediaError(reason, "The camera track could not be updated."),
        });
        throw reason;
      }
      cameraOnRef.current = enabled;
      setCameraOn(enabled);
      await heartbeatRef.current?.();
      setCameraError("");
      logMedia(enabled ? "camera published" : "camera unpublished", {
        tracks: describeTracks(enabled && track ? new MediaStream([track]) : null),
        peers: [...peerConnectionsRef.current.values()]
          .filter((peer) => peer.direction === localSendDirection).length,
      });
      setError("");
    } catch (reason) {
      setCameraError(mediaError(reason, "Your camera could not be updated."));
    }
  };

  const updateMicrophone = async (enabled: boolean) => {
    try {
      await setMicrophone(enabled);
      setError("");
    } catch (reason) {
      setError(mediaError(reason, "Your microphone could not be updated."));
    }
  };

  const stopScreenShare = useCallback(async () => {
    screenStreamRef.current?.getTracks().forEach((track) => track.stop());
    screenStreamRef.current = null;
    screenOnRef.current = false;
    setScreenOn(false);
    try {
      await Promise.all([...peerConnectionsRef.current.values()]
        .filter((peer) => peer.direction === "t2s")
        .map(({ screenSender }) => screenSender?.replaceTrack(null)));
      logMedia("local screen track unpublished", {
        peers: [...peerConnectionsRef.current.values()].filter((peer) => peer.direction === "t2s").length,
      });
    } catch (reason) {
      logMedia("local screen track unpublication failed", { error: mediaError(reason, "Screen sharing could not stop.") });
      throw reason;
    }
    await heartbeatRef.current?.();
  }, []);

  const shareScreen = async () => {
    try {
      if (!isTeacher) return;
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) throw new Error("Choose a screen or window to share.");
      screenStreamRef.current = stream;
      try {
        await Promise.all([...peerConnectionsRef.current.values()]
          .filter((peer) => peer.direction === "t2s")
          .map(async (peer) => {
            peer.screenBitrate = 1_500_000;
            if (!peer.screenSender) return;
            await peer.screenSender.replaceTrack(videoTrack);
            await setSenderBitrate(peer.screenSender, peer.screenBitrate, "screen");
          }));
      } catch (reason) {
        logMedia("local screen track publication failed", {
          tracks: describeTracks(stream),
          error: mediaError(reason, "The shared screen could not be published."),
        });
        throw reason;
      }
      videoTrack.addEventListener("ended", () => void stopScreenShare(), { once: true });
      screenOnRef.current = true;
      setScreenOn(true);
      logMedia("local screen track published", {
        tracks: describeTracks(stream),
        peers: [...peerConnectionsRef.current.values()].filter((peer) => peer.direction === "t2s").length,
      });
      await heartbeatRef.current?.();
      setError("");
    } catch (reason) {
      logMedia("screen share failed", { error: mediaError(reason, "The screen could not be shared.") });
      setError(mediaError(reason, "Your screen could not be shared."));
    }
  };

  const controlStudentMicrophone = async (participantId: string, allowed: boolean) => {
    const participant = participants.find((entry) => entry.id === participantId);
    const userId = participantId === "all" ? "all" : participant?.userId;
    if (!userId) return;
    try {
      await requestMediaJson(`/api/collaboration/sessions/${encodeURIComponent(sessionId)}/microphone`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userId, allowMicrophone: allowed }),
      });
      setError("");
    } catch (reason) {
      setError(mediaError(reason, "The student's microphone could not be updated."));
    }
  };

  const visibleParticipants = useMemo(() => participants
    .filter((participant) => !participantSearch.trim() ||
      participant.name.toLowerCase().includes(participantSearch.trim().toLowerCase()))
    .sort((left, right) =>
      Number(right.role === "teacher") - Number(left.role === "teacher") ||
      left.name.localeCompare(right.name)),
  [participantSearch, participants]);
  const teacher = participants.find((participant) => participant.role === "teacher");
  const teacherScreenEntry = teacher?.screenOn
    ? remoteMedia.find((entry) =>
      entry.participantId === teacher.id && entry.kind === "video" &&
      entry.source === "screen" && entry.active &&
      entry.stream.getVideoTracks().some((track) => track.readyState === "live" && !track.muted))
    : undefined;
  const localScreenTrack = isTeacher && screenOn
    ? getActiveVideoTrack(screenStreamRef.current)
    : null;
  const teacherScreenTrack = isTeacher
    ? localScreenTrack
    : getActiveVideoTrack(teacherScreenEntry?.stream || null);
  const teacherScreenStream = teacherScreenTrack
    ? isTeacher ? screenStreamRef.current : teacherScreenEntry?.stream || null
    : null;
  const isScreenSharing = Boolean(teacherScreenTrack && teacherScreenStream);
  const screenVideo = !isTeacher && isScreenSharing ? teacherScreenEntry : undefined;
  const localScreen = isTeacher && isScreenSharing ? teacherScreenStream : null;
  const microphoneStatusFor = (participant: Participant): "on" | "muted" | "connecting" => {
    if (participant.id === participantIdRef.current) {
      const track = microphoneStreamRef.current?.getAudioTracks()[0];
      return microphoneOn && track?.enabled && track.readyState === "live" ? "on" : "muted";
    }
    if (!participant.microphoneOn) return "muted";
    const track = remoteMedia.find((entry) =>
      entry.participantId === participant.id && entry.kind === "audio")?.stream.getAudioTracks()[0];
    return track?.enabled && !track.muted && track.readyState === "live" ? "on" : "connecting";
  };
  const teacherMicrophoneStatus = teacher ? microphoneStatusFor(teacher) : "muted";
  const teacherPeerState = teacher && teacher.id !== participantIdRef.current
    ? debugPeerStates[teacher.id]
    : null;
  const teacherCameraEntry = teacher && teacher.id !== participantIdRef.current
    ? remoteMedia.find((entry) =>
      entry.participantId === teacher.id && entry.kind === "video" &&
      entry.source === "camera" && entry.active &&
      entry.stream.getVideoTracks().some((track) => track.readyState === "live" && !track.muted))
    : undefined;
  const isLocalTeacher = isTeacher && (!teacher || teacher.id === participantIdRef.current);
  const teacherCameraTrack = isLocalTeacher
    ? cameraOn ? getActiveVideoTrack(localVideo) : null
    : getActiveVideoTrack(teacherCameraEntry?.stream || null);
  const teacherCameraStream = teacherCameraTrack
    ? isLocalTeacher ? localVideo : teacherCameraEntry?.stream || null
    : null;
  const teacherStream = isScreenSharing ? null : teacherCameraStream;
  const mainStream = isScreenSharing ? teacherScreenStream : teacherStream;
  const mainStageRouteRef = useRef("");
  useEffect(() => {
    const lookingFor = isScreenSharing ? "teacher-screen" : "teacher-camera";
    const selected = localScreen
      ? { source: "local-screen", streamId: localScreen.id }
      : screenVideo
        ? { participantId: screenVideo.participantId, source: "screen", streamId: screenVideo.stream.id }
        : teacherStream
          ? { participantId: teacher?.id, source: "camera", streamId: teacherStream.id }
          : null;
    const route = JSON.stringify({ lookingFor, teacherId: teacher?.id || null, isScreenSharing, selected });
    if (route === mainStageRouteRef.current) return;
    mainStageRouteRef.current = route;
    logMedia("main stage video route", {
      lookingFor,
      teacherId: teacher?.id || null,
      isScreenSharing,
      teacherScreenTrackId: teacherScreenTrack?.id || null,
      selected,
    });
  }, [isScreenSharing, localScreen, screenVideo, teacher?.id, teacherScreenTrack, teacherStream]);
  const mainLabel = localScreen
    ? "Your shared screen"
    : screenVideo
      ? `${screenVideo.name}'s shared screen`
        : teacherStream
          ? `${teacherName}'s camera`
          : "Class camera preview";
  const mainPlaceholderTitle = classStatus === "scheduled"
    ? "Your camera is ready"
    : isTeacher
      ? mediaState === "failed" ? "Video unavailable" : "Waiting for video"
      : teacherPeerState?.reconnecting
        ? "Reconnecting"
        : teacherPeerState?.connection === "connected"
          ? "Waiting for video"
          : "Connecting video";
  const stripParticipants = visibleParticipants.filter((participant) =>
    participant.role !== "teacher" || isScreenSharing);
  const galleryScreen = isScreenSharing ? teacherScreenStream : null;
  const galleryScreenName = localScreen ? "Your shared screen" : `${screenVideo?.name || teacherName}'s shared screen`;
  const hasActiveRemoteTrack = remoteMedia.some((entry) => entry.active);
  const classroomClass = [
    styles.mediaClassroom,
    viewMode === "gallery" ? styles.galleryMode : "",
    viewMode === "speaker" ? styles[`strip_${stripPosition}`] : "",
  ].filter(Boolean).join(" ");
  const cameraForParticipant = (participant: Participant) => {
    if (!participant.cameraOn) return null;
    if (participant.id === participantIdRef.current) return cameraOn ? localVideo : null;
    return remoteMedia.find((entry) =>
      entry.kind === "video" && entry.participantId === participant.id &&
      entry.source === "camera" && entry.active)?.stream || null;
  };
  const connectionStatusFor = (participantId: string): "connecting" | "reconnecting" | "connected" => {
    const state = debugPeerStates[participantId];
    if (state?.reconnecting) return "reconnecting";
    if (state?.connection === "connected") return "connected";
    return "connecting";
  };
  const debugRows = [
    {
      id: participantIdRef.current || "local",
      name: "You",
      video: trackStatus([cameraStreamRef.current, screenStreamRef.current], "video"),
      audio: trackStatus([microphoneStreamRef.current], "audio"),
      connection: "local",
      ice: "local",
    },
    ...participants
      .filter((participant) => participant.id !== participantIdRef.current)
      .map((participant) => {
        const peer = peerConnectionsRef.current.get(
          peerConnectionKey(participant.id, incomingDirection),
        )?.connection;
        const streams = remoteMedia
          .filter((entry) => entry.participantId === participant.id)
          .map((entry) => entry.stream);
        const pair = debugCandidatePairs[participant.id];
        const quality = debugPeerQuality[participant.id];
        const state = debugPeerStates[participant.id];
        return {
          id: participant.id,
          name: participant.name,
          video: trackStatus(streams, "video"),
          audio: trackStatus(streams, "audio"),
          connection: state?.reconnecting ? "Reconnecting" : state?.connection || peer?.connectionState || "not created",
          ice: state?.ice || peer?.iceConnectionState || "not created",
          candidatePair: pair
            ? `${pair.localType}/${pair.remoteType} ${pair.protocol}`
            : "not selected",
          roundTrip: quality?.roundTripMs === null || quality?.roundTripMs === undefined
            ? "measuring"
            : `${quality.roundTripMs} ms`,
          packetLoss: quality?.packetLossPercent === null || quality?.packetLossPercent === undefined
            ? "measuring"
            : `${quality.packetLossPercent}%`,
          bitrate: quality?.videoBitrateKbps === null || quality?.videoBitrateKbps === undefined
            ? "measuring"
            : `${quality.videoBitrateKbps} kbps`,
          resolution: quality?.resolution || "measuring",
          connectionQuality: quality?.poorConnection ? "Poor connection" : "OK",
        };
      }),
  ];

  return (
    <div className={classroomClass}>
      <div className={styles.viewControls}>
        <div className={styles.viewModeButtons} role="group" aria-label="Classroom view">
          <button type="button" aria-pressed={viewMode === "speaker"} onClick={() => setViewMode("speaker")}>Speaker</button>
          <button type="button" aria-pressed={viewMode === "gallery"} onClick={() => setViewMode("gallery")}>Gallery</button>
        </div>
        {viewMode === "speaker" && (
          <label className={styles.stripPositionControl}>
            <span>Strip</span>
            <select aria-label="Participant strip position" value={stripPosition} onChange={(event) => setStripPosition(event.target.value as StripPosition)}>
              <option value="right">Right</option>
              <option value="left">Left</option>
              <option value="top">Top</option>
              <option value="bottom">Bottom</option>
            </select>
          </label>
        )}
      </div>

      {debugEnabled && (
        <aside className={styles.mediaDebugPanel} aria-label="Media diagnostics">
          <strong>Media diagnostics</strong>
          <span>Build: {process.env.NEXT_PUBLIC_BUILD_VERSION || "local"}</span>
          <span>
            Secure context: {debugIceConfig ? (debugIceConfig.secureContext ? "yes" : "no") : "checking"} ·
            TURN configured: {debugIceConfig ? (debugIceConfig.hasTurnRelay ? "yes" : "no") : "checking"}
          </span>
          {debugRows.map((row) => (
            <div className={styles.mediaDebugRow} key={row.id}>
              <strong>{row.name}</strong>
              <span>Video: {row.video}</span>
              <span>Audio: {row.audio}</span>
              <span>Connection: {row.connection}</span>
              <span>ICE: {row.ice}</span>
              {"candidatePair" in row && <span>Candidate pair: {row.candidatePair}</span>}
              {"roundTrip" in row && <span>RTT: {row.roundTrip}</span>}
              {"packetLoss" in row && <span>Packet loss: {row.packetLoss}</span>}
              {"bitrate" in row && <span>Video bitrate: {row.bitrate}</span>}
              {"resolution" in row && <span>Video size: {row.resolution}</span>}
              {"connectionQuality" in row && <span>Network: {row.connectionQuality}</span>}
            </div>
          ))}
        </aside>
      )}

      {viewMode === "speaker" ? (
        <>
          <div className={styles.mediaMain}>
            {mainStream
              ? <VideoView
                stream={mainStream}
                label={mainLabel}
                className={styles.mediaMainVideo}
                muted={isTeacher}
                playPrompt={isTeacher ? undefined : "Tap to play video"}
              />
              : (
                <div className={styles.mediaPlaceholder}>
                  <span className={styles.mediaAvatar}>
                    <ParticipantAvatar name={teacherName} photoUrl={teacher?.profilePhotoUrl || ""} gender={teacher?.gender || ""} />
                  </span>
                  <strong>{mainPlaceholderTitle}</strong>
                  <span>{cameraError || error || (isTeacher ? "Allow camera access to show your video." : "Your tutor's camera will appear here.")}</span>
                </div>
              )}
            {(screenVideo || localScreen) && (
              <span className={styles.screenShareBadge}>
                {localScreen ? "Your screen is shared" : `Screen shared by ${screenVideo?.name}`}
              </span>
            )}
            {!screenVideo && !localScreen && mainStream && (
              <>
                <span className={styles.screenShareBadge}>{mainLabel}</span>
                {teacherStream && (
                  <span className={styles.mainMicIndicator} aria-label={teacherMicrophoneStatus === "on" ? "Tutor microphone track active" : teacherMicrophoneStatus === "connecting" ? "Tutor microphone connecting" : "Tutor microphone muted"}>
                    <ControlIcon name={teacherMicrophoneStatus === "on" ? "microphone" : "microphone-off"} />
                    {teacherMicrophoneStatus === "on" ? "Mic on" : teacherMicrophoneStatus === "connecting" ? "Mic connecting" : "Muted"}
                  </span>
                )}
              </>
            )}
            <span className={styles.mediaConnection} role="status">
              {mediaState === "connected"
                ? hasActiveRemoteTrack ? "Media connected" : "Transport connected · waiting for media tracks"
                : mediaState === "connecting"
                  ? "Connecting video…"
                  : mediaState === "failed"
                    ? "Video unavailable"
                    : "Waiting for participants"}
            </span>
          </div>
          <aside className={styles.participantRail} aria-label="Class participants">
            <div className={styles.participantRailHeader}>
              <strong>Participants</strong>
              <span>{stripParticipants.length}</span>
              {isTeacher && (
                <input
                  className={styles.participantSearch}
                  type="search"
                  value={participantSearch}
                  onChange={(event) => setParticipantSearch(event.target.value)}
                  placeholder="Find a student"
                  aria-label="Find a student"
                />
              )}
            </div>
            <div className={styles.participantList}>
              {stripParticipants.map((participant) => (
                <ParticipantTile
                  key={participant.id}
                  participant={participant}
                  stream={cameraForParticipant(participant)}
                  microphoneStatus={microphoneStatusFor(participant)}
                  connectionStatus={connectionStatusFor(participant.id)}
                  isSelf={participant.id === participantIdRef.current}
                  isSpeaker={activeSpeakerId ? activeSpeakerId === participant.id : participant.role === "teacher"}
                  canManageMicrophone={isTeacher && classStatus === "live"}
                  onToggleMicrophone={() => void controlStudentMicrophone(participant.id, !participant.micAllowed)}
                />
              ))}
              {stripParticipants.length === 0 && (
                <p className={styles.participantEmpty}>
                  {classStatus === "scheduled" ? "Participants will appear when the class starts." : "No other participants are here yet."}
                </p>
              )}
            </div>
          </aside>
        </>
      ) : (
        <div className={styles.mediaGallery} aria-label="Gallery view">
          {galleryScreen && (
            <article className={styles.galleryScreenCard}>
              <div className={styles.participantVideo}>
                <VideoView stream={galleryScreen} label={galleryScreenName} className={styles.participantVideoElement} muted />
              </div>
              <div className={styles.participantMeta}><strong>{galleryScreenName}</strong></div>
            </article>
          )}
          {participants.map((participant) => (
            <ParticipantTile
              key={participant.id}
              participant={participant}
              stream={cameraForParticipant(participant)}
              microphoneStatus={microphoneStatusFor(participant)}
              connectionStatus={connectionStatusFor(participant.id)}
              isSelf={participant.id === participantIdRef.current}
              isSpeaker={activeSpeakerId ? activeSpeakerId === participant.id : participant.role === "teacher"}
              canManageMicrophone={isTeacher && classStatus === "live"}
              onToggleMicrophone={() => void controlStudentMicrophone(participant.id, !participant.micAllowed)}
            />
          ))}
          {participants.length === 0 && <p className={styles.participantEmpty}>Waiting for participants to join.</p>}
        </div>
      )}

      <div className={styles.audioViews} aria-label="Remote participant audio">
        {remoteMedia.filter((entry) => entry.kind === "audio").map((entry) => (
          <AudioView key={`${entry.participantId}-${entry.kind}`} stream={entry.stream} participantName={entry.name} />
        ))}
      </div>
      <div className={styles.mediaControls} role="group" aria-label="Classroom controls">
        <button
          className={`${styles.mediaControlButton} ${microphoneOn ? "" : styles.mediaControlOff}`}
          type="button"
          onClick={() => void updateMicrophone(!microphoneOn)}
          disabled={!isTeacher && !microphoneAllowed}
          aria-label={microphoneOn ? "Mute microphone" : isTeacher || microphoneAllowed ? "Turn microphone on" : "Microphone muted by tutor"}
        >
          <ControlIcon name={microphoneOn ? "microphone" : "microphone-off"} />
          <span>{microphoneOn ? "Mute" : isTeacher || microphoneAllowed ? "Unmute" : "Muted"}</span>
        </button>
        <button
          className={`${styles.mediaControlButton} ${cameraOn ? "" : styles.mediaControlOff}`}
          type="button"
          onClick={() => void updateCamera(!cameraOn)}
          aria-label={cameraOn ? "Turn camera off" : "Turn camera on"}
        >
          <ControlIcon name={cameraOn ? "camera" : "camera-off"} />
          <span>{cameraOn ? "Stop video" : "Start video"}</span>
        </button>
        {isTeacher && classStatus === "live" && (
          screenSharingSupported
            ? <button
              className={`${styles.mediaControlButton} ${screenOn ? styles.mediaControlActive : ""}`}
              type="button"
              onClick={() => screenOn ? void stopScreenShare() : void shareScreen()}
              aria-label={screenOn ? "Stop sharing screen" : "Share screen"}
            >
              <ControlIcon name="screen" />
              <span>{screenOn ? "Stop share" : "Share screen"}</span>
            </button>
            : <span className={styles.mediaUnsupported}>Screen sharing is not available in this browser.</span>
        )}
        {isTeacher && classStatus === "live" && (
          <>
            <button className={styles.mediaControlButton} type="button" onClick={() => void controlStudentMicrophone("all", true)}>
              <ControlIcon name="microphone-all" />
              <span>Unmute all</span>
            </button>
            <button className={styles.mediaControlButton} type="button" onClick={() => void controlStudentMicrophone("all", false)}>
              <ControlIcon name="microphone-off" />
              <span>Mute all</span>
            </button>
          </>
        )}
        {(cameraError || error) && <p className={styles.mediaError} role="alert">{cameraError || error}</p>}
      </div>
    </div>
  );
}
