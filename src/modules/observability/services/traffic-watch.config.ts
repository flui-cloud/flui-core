export interface TrafficWatchConfig {
  /**
   * Public network interfaces, as a regular expression: private networks are
   * not billed. Unset = the public card of each server, whatever its name.
   */
  publicInterfaces: string | null;
  /** Sustained Mbit/s in either direction on one node's public interface. */
  nodeMbps: number;
  /** Share of the provider's included monthly traffic the current pace may reach. */
  monthlyTrafficPercent: number;
  /** Included monthly outgoing traffic, in TB, for every node; unset = the provider's own. */
  includedTrafficTb: number | null;
  /** Requests per second now, against the previous hours, that read as a surge. */
  spikeFactor: number;
  /** Below this many requests per second nothing is a surge. */
  spikeMinRps: number;
  /** Rate-limited requests (429) in ten minutes. */
  rateLimitedPer10m: number;
  /** Server errors as a share of requests in ten minutes, once there are enough requests. */
  edgeErrorPercent: number;
  edgeErrorMinRequests: number;
  /** One application: server errors as a share of its requests in five minutes. */
  appErrorPercent: number;
  /** One application: 95% of its requests take less than this many seconds. */
  appSlowSeconds: number;
}

const positive = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
};

export function trafficWatchConfigFrom(
  get: (key: string) => string | undefined,
): TrafficWatchConfig {
  const included = get('FLUI_ALERT_INCLUDED_TRAFFIC_TB');
  return {
    publicInterfaces: get('FLUI_ALERT_PUBLIC_INTERFACES')?.trim() || null,
    nodeMbps: positive(get('FLUI_ALERT_NODE_MBPS'), 500),
    monthlyTrafficPercent: positive(
      get('FLUI_ALERT_MONTHLY_TRAFFIC_PERCENT'),
      80,
    ),
    includedTrafficTb:
      included && included.trim() !== '' ? positive(included, 0) : null,
    spikeFactor: positive(get('FLUI_ALERT_SPIKE_FACTOR'), 3),
    spikeMinRps: positive(get('FLUI_ALERT_SPIKE_MIN_RPS'), 5),
    rateLimitedPer10m: positive(get('FLUI_ALERT_RATE_LIMITED_PER_10M'), 20),
    edgeErrorPercent: positive(get('FLUI_ALERT_EDGE_ERROR_PERCENT'), 5),
    edgeErrorMinRequests: positive(
      get('FLUI_ALERT_EDGE_ERROR_MIN_REQUESTS'),
      100,
    ),
    appErrorPercent: positive(get('FLUI_ALERT_APP_ERROR_PERCENT'), 10),
    appSlowSeconds: positive(get('FLUI_ALERT_APP_SLOW_SECONDS'), 1),
  };
}
