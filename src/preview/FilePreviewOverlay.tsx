/**
 * Right-side file preview panel, registered into the additive `shell.overlay`
 * list slot. Renders nothing until a file is opened from the File Browser;
 * supports text (highlight.js), images (data URL), binary placeholders, and
 * loading/error states. The inject face arrives as top-level props (spread by
 * the renderer); the overlay only needs the store for preview state.
 */
import { useEffect, useMemo } from 'react';
import type { GlobalStandardProps, PropsStore } from '@deepseek-ai/dsh-client-ui-slots';
import type { EnhanceStoreHandle } from '../store';
import type { EnhanceInjected } from '../injected';
import { highlightCode } from '../highlight';
import { formatSize } from '../ui';
import { closePreview } from '../preview';

export type FilePreviewOverlayProps = GlobalStandardProps &
  PropsStore<EnhanceStoreHandle> &
  EnhanceInjected;

export function FilePreviewOverlay(props: FilePreviewOverlayProps) {
  const { useStore, actions } = props;
  const preview = useStore((s) => s.preview);

  // Esc closes the panel.
  useEffect(() => {
    if (!preview) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closePreview(actions);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [preview, actions]);

  const html = useMemo(() => {
    if (!preview || preview.status !== 'ready' || preview.read?.kind !== 'text') return '';
    return highlightCode(preview.read.content, preview.read.language || undefined);
  }, [preview]);

  if (!preview) return null;

  const body = () => {
    if (preview.status === 'loading') {
      return (
        <div className="dwe-preview-message">
          <span className="dwe-spinner" /> 加载中…
        </div>
      );
    }
    if (preview.status === 'error') {
      return <div className="dwe-preview-message dwe-error">读取失败：{preview.message}</div>;
    }
    const read = preview.read;
    if (!read) return null;
    if (read.kind === 'text') {
      return (
        <pre className="dwe-preview-code">
          <code dangerouslySetInnerHTML={{ __html: html }} />
          {read.truncated ? (
            <div className="dwe-hint" style={{ padding: '8px 0' }}>
              ⚠ 文件较大，仅显示前 {formatSize(512 * 1024)}（共 {formatSize(read.size)}）。
            </div>
          ) : null}
        </pre>
      );
    }
    if (read.kind === 'image') {
      return (
        <div className="dwe-preview-image">
          <img src={read.dataUrl} alt={read.name} />
        </div>
      );
    }
    return (
      <div className="dwe-preview-message">
        二进制文件（{formatSize(read.size)}），暂不支持预览。
      </div>
    );
  };

  return (
    <div className="dwe-preview">
      <div className="dwe-preview-header">
        <span className="dwe-preview-name">{preview.name}</span>
        <span className="dwe-preview-path">{preview.path}</span>
        <button
          type="button"
          className="dwe-iconbtn"
          title="关闭 (Esc)"
          onClick={() => closePreview(actions)}
        >
          ✕
        </button>
      </div>
      <div className="dwe-preview-body">{body()}</div>
    </div>
  );
}
