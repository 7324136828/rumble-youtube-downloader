import React from 'react';
import { downloadStatusLabel, isIndeterminateDownload, isProcessingDownload, isRecordingDownload } from '../downloadUtils';
import './DownloadSettings.css';

export default function DownloadProgress({ media }) {
  const indeterminate = isIndeterminateDownload(media);
  const label = isProcessingDownload(media) ? 'Video processing' : isRecordingDownload(media) ? 'Recording progress' : 'Download progress';
  const progress = Number.isFinite(media.progress) ? Math.max(0, Math.min(100, Math.round(media.progress))) : 0;
  return <div className={`progress-track${indeterminate ? ' progress-indeterminate' : ''}`} role="progressbar" aria-label={label} aria-valuetext={indeterminate ? downloadStatusLabel(media) : undefined} aria-valuenow={indeterminate ? undefined : progress} aria-valuemin={0} aria-valuemax={100}>
    <div className="progress-fill" style={indeterminate ? undefined : { width: `${progress}%` }} />
  </div>;
}
