# QGIS MCP connector

English | [中文](README.zh.md)

A programmatic connector supplies reviewed schema pins, short tool descriptions, an instructions policy, an exact resource URI allowlist, and an execution authorizer. Mount it with the Cordis tool registry. The host owns route selection and must resolve every invocation to a canonical target identity before granting its write lease.

The route table keeps tokens and unknown outcomes for one host process. Reconcile a write using a trusted target readback before releasing the target for another write.

Mount the host route policy with explicit bindings for session, tool, provider, and canonical resource. The bindings control discovery, Path A admission, and execution. PostGIS templates admit fixed read operations. GeoServer templates require route authorization and a publish token. The optional ingestion tool copies a pinned GeoPackage into its authorized Session and returns a receipt for data preview.
