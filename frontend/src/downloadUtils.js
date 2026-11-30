import { formatSize } from './mediaUtils';

const PROCESSING_STAGES = {
  checking: 'Checking browser compatibility',
  converting: 'Converting for browser playback',
  thumbnail: 'Generating thumbnail',
  merging: 'Combining video and audio',
  finalizing: 'Saving recording',
  processing: 'Preparing video for playback',
};

function clampProgress(media) {
  return Number.isFinite(media?.progress) ? Math.max(0, Math.min(100, Math.round(media.progress))) : 0;
}

export function isProcessingDownload(media) {
  return media?.status === 'processing' || Object.hasOwn(PROCESSING_STAGES, media?.stage || '');
}

// A stream recording is a library row that stays "downloading" with stage
// "recording" while the recorder writes it. Live sources have no known length,
// so progress stays 0 and only the recorded size grows.
export function isRecordingDownload(media) {
  return media?.stage === 'recording' && !['processing', 'failed', 'ready'].includes(media?.status);
}

// True when the progress bar has no meaningful percentage to show.
export function isIndeterminateDownload(media) {
  return isProcessingDownload(media) || (isRecordingDownload(media) && clampProgress(media) === 0);
}

export function downloadStatusLabel(media) {
  if (isProcessingDownload(media)) return PROCESSING_STAGES[media.stage] || PROCESSING_STAGES.processing;
  const progress = clampProgress(media);
  if (isRecordingDownload(media)) {
    const size = formatSize(media.file_size);
    return ['Recording', size || 'Starting', progress > 0 ? `${progress}%` : ''].filter(Boolean).join(' · ');
  }
  const label = media?.status === 'queued' ? 'Queued' : 'Downloading';
  return `${label} · ${progress}%`;
}
