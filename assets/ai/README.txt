모두의 재고장 v2.9 — 정밀 AI 알약 카운터 자산 (assets/ai)

이 폴더는 알약 카운터의 '정밀 AI'가 처음 실행될 때만 지연 다운로드되어
Cache API `modoo-inventory-ai-v1` 에 저장됩니다(sw.js 프리캐시 아님).

1) yolo11s_pill_kaggle_832_fp16.onnx (19.06MB)
   - 원본 모델: alexanderyyy/yolo11s-pills-detection-832x832 (Kaggle) — 페이지 표기 라이선스 Apache-2.0
   - PyTorch(.pt, 19.2MB) → ONNX FP16 변환 (opset 18, input images [1,3,832,832], output output0 [1,5,14196])
   - 사용법: 2×2 타일(타일마다 832 letterbox) · th=0.20 · NMS IoU 0.45 · 타일 경계 20px 내 걸친 검출끼리 중심 30px 이내 중복 제거
   - 출처 표기: Pill AI: alexanderyyy/yolo11s-pills-detection-832x832 (Kaggle)

2) ONNX Runtime Web 1.31.1 (MIT License, © Microsoft Corporation)
   - ort.wasm.min.js · ort-wasm-simd-threaded.mjs · ort-wasm-simd-threaded.wasm (wasm 전용 빌드, 약 14.9MB)
   - npm onnxruntime-web@1.31.1 의 dist 파일 그대로
   - GitHub Pages(COOP/COEP 없음) 호환을 위해 numThreads = 1 로 실행
