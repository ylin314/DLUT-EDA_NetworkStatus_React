import { checkUserAgent, formatBytes, formatFee, formatMacAddress } from '../utils/formatters.js';
import { getGatewayState } from './campusNetwork.js';

const hasValue = (value) => value !== null && value !== undefined && value !== '';

export function formatNetworkStatus(payload, userAgent = '') {
  const networkState = getGatewayState(payload);
  return {
    result: networkState === 'online' ? 1 : networkState === 'offline' ? 0 : null,
    networkState,
    onlineStatus: networkState === 'online' ? '在线' : networkState === 'offline' ? '离线' : '暂时无法确认',
    account: payload.uid || '-',
    name: payload.NID || '-',
    ipAddress: payload.v4ip || payload.v46ip || '-',
    macAddress: hasValue(payload.olmac) ? formatMacAddress(payload.olmac) : '-',
    remainingFlow: hasValue(payload.olflow) ? formatBytes(payload.olflow) : '-',
    remainingFee: hasValue(payload.fee) ? formatFee(payload.fee) : '-',
    terminalType: checkUserAgent(userAgent),
    v4ip: payload.v4ip,
    v46ip: payload.v46ip,
  };
}

export function unavailableNetworkStatus({ disconnected = false } = {}) {
  return {
    result: null,
    networkState: disconnected ? 'disconnected' : 'unknown',
    onlineStatus: disconnected ? '网络连接已断开' : '暂时无法确认',
  };
}
