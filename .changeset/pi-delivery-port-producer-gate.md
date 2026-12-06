---
"@zhushanwen/pi-delivery-port": patch
---

Delivery port now validates every envelope payload against the customType contract registry before delivering; unregistered customType or schema-invalid payloads fail fast instead of being written out.
