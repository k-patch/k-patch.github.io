---
slug: 한글-패치
legacySlug: 테디스-헤이븐-한글-패치
order: 1
title: 한글 패치
summary: UI·대사 번역과 폰트 병합, 키 없는 하드코딩 문구까지 한국어로 바꾸는 패치입니다
versionDate: 2026-11-28
files:
  - url: /files/teddys-haven/teddys-haven-korean-patch.zip
    name: 한글 패치 (게임 폴더에 압축 해제)
sources:
  - name: Pretendard (SIL OFL 1.1)
    url: https://github.com/orioncactus/pretendard
images:
  - /files/teddys-haven/korean-patch/images/1.jpg
  - /files/teddys-haven/korean-patch/images/2.jpg
  - /files/teddys-haven/korean-patch/images/3.jpg
  - /files/teddys-haven/korean-patch/images/4.jpg
  - /files/teddys-haven/korean-patch/images/5.jpg
---

통상적으로 화면에 출력되는 문자들은 `텍스트 리소스`(.locres) 로 구성되어 게임이 업데이트가 되어도 크게 문제 없이 동작되지만  
하드코딩 된 문자들은 코드가 변경될 때 크게 영향이 가므로 이에 대해 두 개의 번역 패치 파일로 제공 됩니다.  

참고로 스킬같은 경우 **충격적**이게도 **키값(보통 KEY 또는 ID같은 중복 없는 고유값) 자체를 스킬 이름으로 출력 및 세이브 파일에 밖어넣는 기행**을 보여주더라구요... 스탯 또한 마찬가지라 출력할 때만 키값을 한글로 치환해서 작업을 진행했습니다...  
업데이트시 게임이 정상적으로 안되거나 번역이 이상하게 나온다면`TeddysHaven-Korean_2_P.pak` 를 제거해서 진행해보길 바랍니다.

### 번역 내역

- 대부분 플레이어에게 노출되지 않는 플러그인 enum·개발용 문자열은 제외하고 번역 됬습니다.
- 게임 폰트에 한글 글리프를 병합했습니다. 원본 서체의 굵기·자간은 유지하고 필요한 음절만 추가했으며, 폰트는 Pretendard(SIL OFL 1.1)입니다. 아래쪽 출처 참고.
- 대사창의 글자 크기가 유연하게 동작되지 않아 글자가 가려지는 문제가 있어 대사창 글자 크기를 좀 줄였습니다.

### 하드코딩 문구 보완

locres로는 바꿀 수 없는 키 없는 문자열과 키 자체를 문자로 출력하고 있는 것들을 별도 오버레이(`TeddysHaven-Korean_2_P`)로 보완했습니다.

- HUD 날짜·레벨, 저장 슬롯, 마지막 저장 시각, 종료 메시지 등 위젯 리터럴
- 강화(Enchantment) 등 데이터테이블 행 이름
- 엔진 UI 문자열, 스킬 등등

### 설치 방법

1. Steam 라이브러리에서 **Teddy's Haven** 우클릭 → **관리** → **로컬 파일 탐색**으로 게임 설치 폴더를 엽니다.
2. 내려받은 `teddys-haven-korean-patch.zip`의 압축을 **게임 설치 폴더**에 풉니다.
3. 아래 파일이 들어갔는지 확인합니다.

```
TeddysHaven/ (게임 설치 폴더, TeddysHaven.exe가 있는 곳)
└── TeddysHaven/
    └── Content/
        └── Paks/
            ├── TeddysHaven-Korean_P.pak
            ├── TeddysHaven-Korean_P.utoc
            ├── TeddysHaven-Korean_P.ucas
            ├── TeddysHaven-Korean_2_P.pak
            ├── TeddysHaven-Korean_2_P.utoc
            └── TeddysHaven-Korean_2_P.ucas
```

**주의**

- 게임이 업데이트되면 위젯·데이터테이블을 덮어쓰는 `TeddysHaven-Korean_2_P.*`가 새 빌드와 어긋날 수 있습니다. 그럴 때는 이 파일들만 지우고 플레이 하시기 바랍니다.
