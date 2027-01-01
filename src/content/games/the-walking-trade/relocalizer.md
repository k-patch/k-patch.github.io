---
slug: 한글-번역-개선-모드
legacySlug: 더-워킹-트레이드-한글-번역-개선-모드
order: 1
title: 한글 개선 모드
summary: 공식 적용 된 한국어 번역을 개선한 모드
versionDate: 2026-11-26
files:
  - url: /files/the-walking-trade/relocalizer.zip
    name: 번역 모드 (플러그인 + 한글 번역)
  - url: /files/the-walking-trade/ko.json
    name: 한글 번역 파일 (업데이트용)
---
공식 한글화의 오역과 어색한 직역투를 개선한 모드 입니다

게임 업데이트가 되어도 큰 문제 없이 동작되도록 개선 된 것들만 교체 되도록 만들어졌습니다.  
자세한건 설치 방법을 참고하세요.

### 설치 방법

모드 로더가 설치돼 있어야 합니다. [**모드 로더 설치 방법**](/games/더-워킹-트레이드/모드-로더-설치-방법/) 을 참고하세요.  

오른쪽의 **파일 선택** 버튼을 눌러 필요한 파일을 다운로드하고 아래 절차대로 진행합니다.  

1. Steam 라이브러리에서 **The Walking Trade** 우클릭 → **관리** → **로컬 파일 탐색**을 선택해 게임 폴더로 이동합니다.
2. `relocalizer.zip`의 압축을 게임 폴더에 그대로 풉니다.
3. 이후 번역만 업데이트할 때는 `ko.json`을 받아 `BepInEx/plugins/Relocalizer/translations/ko.json` 경로에 덮어씁니다.
4. 게임을 실행한 뒤 **설정 → 언어 → 한국어**를 선택합니다.

#### 설치 후 폴더 구조

```text
The Walking Trade/
├── The Walking Trade.exe
└── BepInEx/
    └── plugins/
        └── Relocalizer/
            ├── Relocalizer.dll
            └── translations/
                └── ko.json
```
