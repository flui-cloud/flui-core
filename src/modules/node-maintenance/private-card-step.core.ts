/**
 * On OVH the card of the private network is joined to a running server, and
 * the system names it after the slot it lands in. The slot is another one once
 * the server has been off, so the name changes and K3s, told to use the old
 * one, does not start any more. This keeps the name the card has now, and
 * leaves no way out over IPv6: Google's image registries refuse OVH's
 * addresses there. New servers get both from their first start.
 */
export const PRIVATE_CARD_STEP = `CARD_PLAN=\${FLUI_CARD_PLAN:-/etc/netplan/60-flui-private.yaml}
CARD_NET=\${FLUI_CARD_NET:-/sys/class/net}
if [ -f "$CARD_PLAN" ] && ! grep -q 'set-name:' "$CARD_PLAN"; then
  CARD=$(sed -n 's/^    \\([a-z][a-z0-9]*\\):$/\\1/p' "$CARD_PLAN" | head -n 1)
  CARD_MAC=$(cat "$CARD_NET/$CARD/address" 2>/dev/null)
  if [ -n "$CARD" ] && [ -n "$CARD_MAC" ]; then
    awk -v card="$CARD" -v mac="$CARD_MAC" '
      $0 == "    " card ":" {
        print "    flui-private:"
        print "      match:"
        print "        macaddress: \\"" mac "\\""
        print "      set-name: \\"" card "\\""
        next
      }
      { print }
      END {
        print "      routes:"
        print "        - to: \\"::/0\\""
        print "          type: unreachable"
        print "          metric: 1"
      }' "$CARD_PLAN" > "$CARD_PLAN.flui"
    chmod 600 "$CARD_PLAN.flui"
    mv "$CARD_PLAN.flui" "$CARD_PLAN"
    netplan generate >/dev/null 2>&1 || true
    log "the private network keeps its card after a restart"
  fi
fi
`;
