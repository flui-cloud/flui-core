/** A job in the space of the original goes by itself, whatever became of who started it. */
export const GOES_AFTER_SECONDS = 24 * 3600;

/** A server that goes without closing its connections leaves a dump waiting for it. Two hours, unless asked sooner. */
export const NOTICES_WHO_IS_GONE = {
  sysctls: [
    { name: 'net.ipv4.tcp_keepalive_time', value: '20' },
    { name: 'net.ipv4.tcp_keepalive_intvl', value: '5' },
    { name: 'net.ipv4.tcp_keepalive_probes', value: '4' },
  ],
};
