# Third-party software

QWATCH ships these libraries and models in `vendor/` so it runs with no internet connection.
Each keeps its own license.

| Path | Project | License |
|---|---|---|
| `vendor/qr/qrcode.js` | [qrcode-generator 2.0.4](https://github.com/kazuhikoarase/qrcode-generator/tree/83b7e8fe3fddd3b0368dbafd6ce56995bd25e3c8), Kazuhiko Arase | MIT; see `vendor/qr/LICENSE` |
| `vendor/yolox/yolox_s.onnx` | YOLOX-s person detector, Megvii (github.com/Megvii-BaseDetection/YOLOX) | Apache-2.0 |
| `vendor/yolox/ort.min.js`, `ort-wasm-simd-threaded.*` | ONNX Runtime Web 1.20.1, Microsoft | MIT |
| `vendor/tf.min.js` | TensorFlow.js 4.22, Google | Apache-2.0 |
| `vendor/coco-ssd.min.js` | TensorFlow.js COCO-SSD 2.2.3, Google (patched: reads `self.QW_IOU` as the NMS IoU) | Apache-2.0 |
| `vendor/ssdlite/` | SSDLite MobileNet v2 model for COCO-SSD, Google | Apache-2.0 |
| `vendor/paper-shaders/` | @paper-design/shaders 0.0.84, Paper (liquid-metal logo); see its `LICENSE` and `NOTICE` | Apache-2.0 |

Web fonts (Anton, Montserrat) load from Google Fonts when online (SIL Open Font License); without a connection
the page falls back to system fonts.
