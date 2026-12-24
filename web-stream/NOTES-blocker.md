# 2026-12-23 17:05 CST blocker: SDK TLS pinning vs VM egress MITM

- Live test: browser frames reached VM agent via Supabase (236+ frames), session started, but no metrics.
- Native SDK log: Metrics authorization / POST /device/pair / usage verification all fail:
  `SSL certificate problem: self signed certificate in certificate chain`, PEER_FAILED_VERIFICATION.
- System curl with /etc/ssl/cert.pem, ca-certificates.crt, or egress ca-bundle.pem all verify OK
  (issuer CN=Hatch Sandbox Egress CA). strace: SDK opens SSL_CERT_FILE bundle. Still fails,
  also with Hatch-CA-only SSL_CERT_FILE.
- Binary strings in libsmartspectra.so: `tls_pinning.cc`, `kAmazonRootCAPemBundle`,
  `kDefaultAmazonRootCAPins`, "TLS pinning: Connection rejected - certificate chain does not...",
  internal `ServerConfig::SkipTlsPinning` with no public option/env found in index.d.ts.
- Conclusion: SDK pins Amazon Root CA; VM egress MITM proxy cert can never pass. Direct egress
  unavailable (fake-IP DNS, transparent proxy speaks HTTP). VM-hosted SDK cannot authorize.
- Agent stopped 2026-12-23 ~17:06 CST. Options presented to user: Android APK on paired phone
  (recommended), free cloud VM running agent, Intel Mac VM/Docker (previously declined), or drop contest.
