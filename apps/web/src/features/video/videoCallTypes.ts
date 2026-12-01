import { VideoParticipant } from '@cineva/shared';

export type VideoCallConnectionStatus =
  | 'idle'
  | 'requesting-permissions'
  | 'connecting'
  | 'connected'
  | 'error'
  | 'unsupported';

export type PermissionErrorType =
  | 'CAMERA_DENIED'
  | 'MIC_DENIED'
  | 'BOTH_DENIED'
  | 'DEVICE_NOT_FOUND'
  | 'UNSUPPORTED'
  | 'UNKNOWN';

export interface RemotePeerState {
  participant: VideoParticipant;
  stream: MediaStream | null;
  connectionState: RTCPeerConnectionState;
  isMuted: boolean;
  isCameraOff: boolean;
}

export interface VideoPeerDisplayState {
  participantId: string;
  displayName: string;
  isLocal: boolean;
  isMuted: boolean;
  isCameraOff: boolean;
  connectionState?: RTCPeerConnectionState;
  stream?: MediaStream | null;
  peerDebugId?: string;
}

