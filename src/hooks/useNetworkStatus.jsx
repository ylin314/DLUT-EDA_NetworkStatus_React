import { useState, useEffect, useCallback, useRef } from 'react';
import { MAINTENANCE_NOTICE } from '../config/notices';
import { fetchDrcomStatus } from '../services/campusNetwork';
import { formatNetworkStatus, unavailableNetworkStatus } from '../services/networkStatus';

export function useNetworkStatus() {
  const [data, setData] = useState(null);
  const [bannerMessage, setBannerMessage] = useState(null);
  const hasCheckedFlow = useRef(false);
  const activeRequest = useRef(null);
  const dismissBanner = useCallback(() => setBannerMessage(null), []);

  // Button operations and background refresh share one request and the same status data.
  const loadData = useCallback(() => {
    if (activeRequest.current) return activeRequest.current.promise;
    if (!navigator.onLine) {
      setData(unavailableNetworkStatus({ disconnected: true }));
      return Promise.reject(new Error('网络连接已断开'));
    }
    const controller = new AbortController();
    const request = { controller, promise: null };
    activeRequest.current = request;
    request.promise = (async () => {
      try {
        const payload = await fetchDrcomStatus({ signal: controller.signal });
        if (activeRequest.current !== request) return payload;
        if (MAINTENANCE_NOTICE.enabled && !hasCheckedFlow.current) {
          const olflow = Number(payload.olflow);
          if (Number.isFinite(olflow)) {
            hasCheckedFlow.current = true;
            if (olflow > MAINTENANCE_NOTICE.flowUpperBound || olflow < 0) {
              setBannerMessage(MAINTENANCE_NOTICE.message);
            }
          }
        }
        setData(formatNetworkStatus(payload, navigator.userAgent));
        return payload;
      } catch (error) {
        if (activeRequest.current === request) {
          setData(unavailableNetworkStatus({ disconnected: !navigator.onLine }));
        }
        throw error;
      } finally {
        if (activeRequest.current === request) activeRequest.current = null;
      }
    })();
    return request.promise;
  }, []);

  useEffect(() => {
    const refresh = () => { loadData().catch(() => {}); };
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    const initialTimer = window.setTimeout(refresh, 0);
    const interval = window.setInterval(refresh, 3000);
    window.addEventListener('focus', refresh);
    window.addEventListener('online', refresh);
    window.addEventListener('offline', refresh);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearTimeout(initialTimer);
      window.clearInterval(interval);
      window.removeEventListener('focus', refresh);
      window.removeEventListener('online', refresh);
      window.removeEventListener('offline', refresh);
      document.removeEventListener('visibilitychange', onVisible);
      const request = activeRequest.current;
      activeRequest.current = null;
      request?.controller.abort();
    };
  }, [loadData]);

  useEffect(() => {
    if (!bannerMessage) return;
    const timer = window.setTimeout(() => setBannerMessage(null), MAINTENANCE_NOTICE.duration);
    return () => window.clearTimeout(timer);
  }, [bannerMessage]);

  return { data, loadData, bannerMessage, dismissBanner };
}
