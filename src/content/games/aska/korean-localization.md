---
slug: 한글화-모드
legacySlug: 아스카-한글화-모드
order: 1
title: 한글화 모드
versionDate: 2026-11-01
downloadCount: 0
files:
  - url: /files/aska/aska-korean-localization.zip
    name: 아스카 한글화 모드 + 한글 번역
  - url: /files/aska/korean.json
    name: 한글 번역 파일 (업데이트용)
---

현재 온라인에 공개되어 있는 것은 패치고 이건 `BepInEx` 에서 돌아가는 한글화 모드 입니다.  

공식 언어 테이블에서 총 14개 카탈로그를 추출하여 AI 번역을 적용하였습니다.  
패치는 코드 자체를 수정하지만 모드는 언어만 별도로 적용이 가능하도록 구현되었기에 게임이 업데이트가 되어도 코드가 크게 변경이 없으면 대게는 이상없이 동작됩니다.  

### 설치 방법

모드 로더가 설치돼 있어야 합니다. [**모드 로더 설치 방법**](/games/아스카/모드-로더-설치-방법/) 을 참고하세요.  

오른쪽의 **파일 선택** 버튼을 눌러 파일을 받습니다.  
`aska-korean-localization.zip`에는 로컬라이제이션 모드와 한글 번역 데이터만 들어 있습니다.  
이후 업데이트 된 번역이 필요하면 `korean.json`만 받아 `BepInEx/plugins/AskaLocalization/` 폴더에 덮어쓰면 됩니다.

1. Steam 라이브러리에서 **ASKA** 우클릭 → **관리** → **로컬 파일 탐색**을 열어 게임 폴더로 이동합니다.
2. 다운로드한 `aska-korean-localization.zip`의 압축을 게임 폴더에 그대로 풉니다.
3. 설치 후 `BepInEx/plugins/AskaLocalization/AskaLocalizationMod.dll`과 `BepInEx/plugins/AskaLocalization/korean.json`이 있어야 합니다.
4. 예전에 `BepInEx/plugins` 바로 아래에 `AskaLocalizationMod.dll`이나 `korean.json`을 평면으로 설치했다면 삭제합니다. 모드는 `BepInEx/plugins` 바로 아래의 `korean.json`을 폴더보다 먼저 읽기 때문에, 예전 파일이 남아 있으면 새 번역이 적용되지 않습니다.
5. 게임을 실행해서 한글이 나오는지 확인합니다.

아래는 한글 모드를 설치한 뒤 `BepInEx/plugins/AskaLocalization`에 들어가야 하는 파일입니다.

```
ASKA/ (게임 설치 폴더)
├── Aska.exe
└── BepInEx/
    └── plugins/
        └── AskaLocalization/
            ├── AskaLocalizationMod.dll (로컬라이제이션 모드 플러그인)
            └── korean.json             (한글 번역 데이터)
```
