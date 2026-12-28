/* ============================================================
   모두의 재고장(모재) v2 — Supabase 공용 DB · Gemini 자동 인식 설정
   ------------------------------------------------------------
   · supabaseUrl / publishableKey 가 비어 있거나 잘못되면
     앱은 자동으로 "이 기기에만 저장" 로컬 전용 모드로 안전하게 동작합니다.
   · 두 값은 Supabase 대시보드 → Project Settings → API 에서 복사합니다.
       - Project URL                        → supabaseUrl
       - Publishable key (sb_publishable_…) → publishableKey
   · ⚠ 여기에 들어가는 키는 공개돼도 되는 Publishable key 뿐입니다.
     service_role(secret) 키·Gemini API 키는 절대 넣지 마세요.
     (Gemini 키는 Supabase Edge Function Secret `GEMINI_API_KEY` 에만 둡니다)
   · 약국 코드는 이 파일에 적지 않습니다. 앱의 "재고장 기록 → 공용 연결"에서
     한 번 입력하면 그 폰의 localStorage 에만 기억됩니다.
   · 순서 안내: work/modoo-inventory/pwa/SETUP_KO.md
   ============================================================ */
export const INVENTORY_CONFIG = {
  // 모두의 카세트와 같은 Supabase 프로젝트입니다 (inventory_ 접두사 테이블만 사용)
  supabaseUrl: 'https://lbaczbkqgbydqqjrccjr.supabase.co',
  // 공개용 Publishable key (공개돼도 되는 키)
  publishableKey: 'sb_publishable_0Ib-pbFRaih59oW5fKcO-w_hLFEH81Y',

  // 테이블·함수 이름 (schema.sql / Edge Function 배포 이름과 같아야 해요)
  table: 'inventory_records',
  // Supabase에 실제 배포된 Edge Function 이름 (2026-12-28 배포: hyper-handler · Verify JWT OFF)
  analyzeFunction: 'hyper-handler',
  // 자동 인식 주소를 따로 지정할 때만 채웁니다. 비우면 <supabaseUrl>/functions/v1/<analyzeFunction>
  analyzeUrl: '',

  // 다른 직원의 기록을 확인하는 주기(초). 화면이 보일 때만 돕니다.
  pollSeconds: 10,
};
