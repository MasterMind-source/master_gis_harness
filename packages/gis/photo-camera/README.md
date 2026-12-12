# Photo camera metadata

This optional package owns `photo.camera.inspect`. It reads approved Session JPEGs through ExifTool and reports image dimensions, observed camera and capture metadata, byte count and SHA-256. A missing calibration or datum stays unknown.

Enable the bundled Cordis patch with canonical deployment paths for Python, Bubblewrap, ExifTool and a Session workspace. Pin the ExifTool version and binary SHA-256. The worker uses a private scratch directory, a read-only mount view and an isolated network namespace. The initial limit is 25 images and 16 MiB total. Processing uses one managed call at a time.

## Model Experience

The tool takes Session-relative JPEG paths and distinct image IDs. A successful result returns bounded structured metadata and a source receipt. Unsafe paths and unavailable or mismatched runtimes return native errors. Results enter model context only through the ordinary tool-result mechanism.

## Known Limitations and Deferred Work

The first release covers JPEG EXIF observations. MakerNotes, calibration and control-data imports, other formats, deployment compatibility outside the tested Linux environment, and scientific validation remain open. This package does not adjust imagery.
