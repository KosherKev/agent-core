# Deploy: runner egress (risk tier: low)

The runner user must have **no network route except the gateway socket**. The gateway holds every token and talks to GitHub and the model providers; the runner should reach nothing else.

**agent-core does not enforce this and does not check it.** Access control in agent-core is kernel file permissions on the Unix socket and the gateway's directories. It has no view of the host firewall, and `agent doctor` cannot see iptables. `agent doctor` prints `egress: not checked (host firewall, see docs/DEPLOY-egress.md)` as a reminder; that line never changes doctor's exit code.

On a stock VM the runner can reach api.github.com directly (HTTP 200 was observed during the M1b-3 Linux proof). Anything the runner can reach directly bypasses the gateway's checks.

## Proved example (Linux, host configuration)

Reject new outbound connections from the runner uid:

```
iptables -I OUTPUT 1 -m owner --uid-owner <runner uid> -m conntrack --ctstate NEW -j REJECT
```

This was proved on the VM. Unix-socket traffic to the gateway is not affected, because it does not pass through iptables. Caveats: this is host configuration, outside agent-core; it does not survive a reboot unless you persist it; IPv6 needs the same rule with `ip6tables`; and you must re-test that the runner can still reach the gateway and can no longer reach api.github.com.
