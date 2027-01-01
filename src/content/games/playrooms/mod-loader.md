---
slug: 모드-로더-설치-방법
order: 0
kind: guide
title: 모드 로더 설치 방법
summary: 플레이룸즈 한글 모드에 필요한 BepInEx 6 IL2CPP 설치 안내입니다.
versionDate: 2027-01-01
files:
  - url: https://builds.bepinex.dev/projects/bepinex_be/794/BepInEx-Unity.IL2CPP-win-x64-6.0.0-be.794%2B54792c7.zip
    name: BepInEx 6 IL2CPP (빌드 794, Windows x64)
sources:
  - name: BepInEx 공식 빌드
    url: https://builds.bepinex.dev/projects/bepinex_be
---

플레이룸즈 한글 모드는 **BepInEx 6 Unity IL2CPP win-x64 빌드 794**에서 제작 됬습니다.

### 설치 방법

1. Steam 라이브러리에서 **Playrooms** 우클릭 → **관리** → **로컬 파일 탐색**을 선택합니다.
2. **다운로드** 버튼으로 BepInEx ZIP을 받아 `Playrooms.exe`가 있는 폴더에 압축을 풉니다.
3. 게임을 한 번 실행합니다. 첫 실행에서는 `BepInEx/interop` 생성으로 로딩이 길어질 수 있습니다.

#### 설치 후 폴더 구조

```text
Playrooms/
├── Playrooms.exe
├── doorstop_config.ini
├── winhttp.dll
└── BepInEx/
    ├── core/
    ├── config/
    ├── interop/
    └── plugins/
```

> **윈도우 디펜더 / 보안 프로그램 오진단 안내:**  
> - BepInEx가 사용하는 DLL 인젝터(`winhttp.dll`)와 메모리 후킹 라이브러리(`dobby.dll`)는 게임 코드를 런타임에 메모리 변조하여 로드하므로, 윈도우 디펜더가 이를 휴리스틱 악성코드(`GameHack` / `Doorstop`)로 오진단할 수 있습니다.
> - 파일이 삭제되었다면 **Windows 보안 → 바이러스 및 위협 방지 → 제외 항목**에 게임 폴더를 추가한 뒤 다시 설치합니다.
