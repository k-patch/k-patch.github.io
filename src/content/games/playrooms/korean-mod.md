---
slug: 한글-모드
order: 1
title: 한글 모드
summary: 메뉴, 조작 안내, 대사, 크리스마스 쇼핑몰 이벤트 등 게임 텍스트 2,396개를 한국어로 번역합니다.
versionDate: 2027-01-01
files:
  - url: /files/playrooms/korean-mod/playrooms-korean-mod.zip
    name: 번역 모드 (플러그인 + 한글 번역)
  - url: /files/playrooms/korean-mod/ko.json
    name: 한글 번역 파일 (업데이트용)
sources:
  - name: Noto Sans CJK KR (SIL OFL 1.1)
    url: https://github.com/notofonts/noto-cjk
images:
  - /files/playrooms/korean-mod/images/1.jpg
  - /files/playrooms/korean-mod/images/2.jpg
  - /files/playrooms/korean-mod/images/3.jpg
  - /files/playrooms/korean-mod/images/4.jpg
---

한글 모드 입니다.  
패치와 다르게 업데이트가 되어도 특별한 문제가 없는한 계속 사용 가능합니다.  
이 모드는 영어 슬롯에 한국어를 적용합니다. 즉, 실행하면 바로 한글이 나와야 됩니다.

### 설치 방법

모드 로더가 설치돼 있어야 합니다. [모드 로더 설치 방법](/games/플레이룸즈/모드-로더-설치-방법/#installation)을 참고하세요.

1. Steam 라이브러리에서 **Playrooms** 우클릭 → **관리** → **로컬 파일 탐색**을 선택합니다.
2. `playrooms-korean-mod.zip`을 내려받아 `Playrooms.exe`가 있는 폴더에 압축을 풉니다.
3. 이후 번역만 업데이트할 때는 `ko.json`을 받아 `BepInEx/plugins/Localization/languages/ko.json` 경로에 덮어씁니다.
4. 게임을 실행하면 됩니다.

#### 설치 후 폴더 구조

```text
Playrooms/
├── Playrooms.exe
└── BepInEx/
    └── plugins/
        └── Localization/
            ├── Playrooms.Localization.dll
            ├── languages/
            │   └── ko.json
            └── fonts/
                ├── NotoSansCJK-Regular.ttc
                └── OFL-NotoSansCJK.txt
```

#### 번역 수정과 비활성화

번역을 수정하려면 `BepInEx/plugins/Localization/languages/ko.json`의 문구를 바꾼 뒤 게임을 다시 실행하세요. `{0}`이나 `%%Count%%` 같은 변수와 서식은 유지해야 합니다.

영어를 다시 사용하려면 게임을 종료하고 `BepInEx/config/playrooms.localization.cfg`의 `[Localization]`에서 `Language = off`로 바꿉니다. 한국어를 다시 적용하려면 `Language = ko`로 되돌리세요.

#### 다른 언어 사용

예를 들어 스페인어를 추가하려면 게임을 종료하고 `languages/ko.json`을 같은 폴더에 `es.json`으로 복사합니다. `name`을 `Español`로 바꾸고 `tables`의 문구를 번역하세요. 복사본의 `font` 항목은 해당 언어에 맞게 지정하거나 삭제해 게임 기본 글꼴을 사용할 수 있습니다.

`BepInEx/config/playrooms.localization.cfg`의 `[Localization]`에 `Language = es`를 지정합니다. 게임을 다시 실행하면 언어 목록에 번역 파일의 `name`이 표시됩니다.

#### 글꼴 변경

기본으로 한글 글꼴 `BepInEx/plugins/Localization/fonts/NotoSansCJK-Regular.ttc`와 라이선스 `BepInEx/plugins/Localization/fonts/OFL-NotoSansCJK.txt`가 함께 설치됩니다.

다른 TTC 글꼴을 쓰려면 게임을 종료하고 파일을 `BepInEx/plugins/Localization/fonts/`에 넣습니다. `BepInEx/config/playrooms.localization.cfg`를 열어 `[Font]` 항목의 `Path`에 파일명을, `Face`에 글꼴 번호를 지정하세요. 설정 파일이 아직 없으면 모드를 설치한 상태로 게임을 한 번 실행한 뒤 종료하세요.

```ini
[Font]
Path = MyFont.ttc
Face = 0
```

`Face`는 TTC에 들어 있는 글꼴의 번호입니다. 첫 번째는 `0`, 두 번째는 `1`이므로 한글을 지원하는 글꼴의 번호를 지정하세요. 설정을 저장한 뒤 게임을 다시 실행하면 적용됩니다.
