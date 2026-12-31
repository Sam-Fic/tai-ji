---
"@zhushanwen/session-core": minor
"@zhushanwen/session-delivery": minor
---

session-core: add the session kernel port layer (`port.ts`) and facet modules (delivery projection, session-relation topology, transcript fold) so runtime and extensions consume one session domain vocabulary. session-delivery: outbox gains a state accessor and projection gains publish helpers used by the kernel facets.
