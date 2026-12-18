import { useEffect, useState, type ImgHTMLAttributes } from "react";
import { isRelayTunneledMediaPath } from "../lib/mobileSheet";
import { relayClient } from "../lib/relayClient";

/**
 * Resolves a daemon media URL so it works identically in local mode (direct src)
 * and E2EE mobile relay mode (fetched & decrypted via relayClient.fetchBlobUrl).
 */
export function useRelayMediaUrl(src: string | undefined | null): {
  resolvedUrl: string;
  loading: boolean;
  failed: boolean;
} {
  const needsRelay = relayClient.isRemoteMode() && isRelayTunneledMediaPath(src);
  const activeHostId = needsRelay ? relayClient.getActiveHostId() : "";
  const [blobUrl, setBlobUrl] = useState<string>("");
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!needsRelay || !src) {
      setBlobUrl("");
      setFailed(false);
      return;
    }
    let cancelled = false;
    setFailed(false);
    void relayClient
      .fetchBlobUrl(src, activeHostId || undefined)
      .then((url) => {
        if (!cancelled) setBlobUrl(url);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [needsRelay, src, activeHostId]);

  if (!needsRelay) {
    return { resolvedUrl: src ?? "", loading: false, failed: false };
  }
  return {
    resolvedUrl: blobUrl,
    loading: !blobUrl && !failed,
    failed,
  };
}

interface RelayImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src?: string;
}

export function RelayImage({ src, alt = "", className = "", ...rest }: RelayImageProps) {
  const { resolvedUrl, loading, failed } = useRelayMediaUrl(src);
  if (failed) {
    return (
      <span className={`m-img-fallback ${className}`.trim()} role="img" aria-label={alt || "图片加载失败"}>
        {alt || "图片加载失败"}
      </span>
    );
  }
  if (loading || !resolvedUrl) {
    return <span className={`m-img-skeleton ${className}`.trim()} aria-hidden="true" />;
  }
  return <img src={resolvedUrl} alt={alt} className={className} {...rest} />;
}
