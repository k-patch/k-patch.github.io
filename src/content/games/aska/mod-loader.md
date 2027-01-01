---
slug: 모드-로더-설치-방법
legacySlug: 아스카-모드-로더-설치-방법
order: 0
kind: guide
title: 모드 로더 설치 방법
summary: 모드를 구동하기 위한 필수 BepInEx 6 IL2CPP 로더 설치 안내입니다
versionDate: 2026-11-30
files:
  - url: https://builds.bepinex.dev/projects/bepinex_be/793/BepInEx-Unity.IL2CPP-win-x64-6.0.0-be.793%2Bdbc82f0.zip
    name: 모드로더 BepInEx 6 IL2CPP
sources:
  - name: BepInEx 6 (Unity IL2CPP)
    url: https://builds.bepinex.dev/projects/bepinex_be
---

아스카의 모든 모드는 **BepInEx 6 IL2CPP** 로더 위에서 동작합니다.  
로더는 모드마다 따로 받을 필요가 없고, 게임 폴더에 한 번만 설치하면 됩니다.

### 설치 방법

1. Steam 라이브러리에서 **ASKA** 우클릭 → **관리** → **로컬 파일 탐색**을 선택해 게임 폴더로 이동합니다.
2. 오른쪽 **다운로드** 버튼으로 `BepInEx-Unity.IL2CPP-win-x64-6.0.0-be.793+dbc82f0.zip`을 받아 게임 폴더에 그대로 풉니다.
3. 게임을 한 번 실행하면 `BepInEx/core`, `BepInEx/interop` 등이 자동으로 생성됩니다.
4. 이후 각 모드 게시글의 설치 방법을 따라 `BepInEx/plugins`에 모드 파일을 넣습니다.

#### 설치 후 폴더 구조

```text
ASKA/ (게임 설치 폴더)
├── Aska.exe
├── GameAssembly.dll
├── UnityPlayer.dll
├── doorstop_config.ini              (모드로더 설정)
├── winhttp.dll                      (모드로더 인젝터)
└── BepInEx/
    ├── core/
    ├── config/
    ├── interop/
    └── plugins/                     (모드 파일을 넣는 곳)
```

> **윈도우 디펜더 / 보안 프로그램 오진단 안내:**  
> - BepInEx가 사용하는 DLL 인젝터(`winhttp.dll`)와 메모리 후킹 라이브러리(`dobby.dll`)는 게임 코드를 런타임에 메모리 변조하여 로드하므로, 윈도우 디펜더가 이를 휴리스틱 악성코드(`GameHack` / `Doorstop`)로 오진단할 수 있습니다.
> - 파일이 삭제되었다면 **Windows 보안 → 바이러스 및 위협 방지 → 제외 항목**에 ASKA 게임 폴더를 추가한 뒤 다시 설치합니다.
> - 게임 첫 실행 시 BepInEx IL2CPP가 Cpp2IL을 통해 `interop` 폴더에 엔진 어셈블리를 자동 생성하므로 최초 로딩 시 수 초간 지연될 수 있습니다.

**되돌리기**: 게임 폴더에서 `winhttp.dll`, `doorstop_config.ini`, `BepInEx` 폴더를 삭제하면 로더 설치 전 상태로 돌아갑니다. (함께 넣은 모드 파일도 삭제됩니다.)
