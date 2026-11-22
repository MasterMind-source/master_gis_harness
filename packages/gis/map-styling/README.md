# GIS map styling

This disabled native bundle creates deterministic, reusable JSON style artifacts. It is visual metadata only and does not alter source data or infer scientifically appropriate class breaks.

`map.create_style` accepts one to three finite, strictly increasing upper bounds, two to four ordered classes, and a separate NoData class. Labels are printable ASCII (1–24 characters), and colors are unique lowercase `#RRGGBB` values other than white. The output is an exclusive `.json` artifact under an authorized Session workspace.
