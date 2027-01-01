---
slug: 모드-로더-설치-방법
legacySlug: 인슈라오디드-모드-로더-설치-방법
order: 0
kind: guide
title: 모드 로더 설치 방법
summary: 모드를 구동하기 위한 필수 dinput8.dll 로더 설치 안내입니다
versionDate: 2026-11-30
files:
  - url: https://github.com/Brabb3l/kfc-parser/releases/latest/download/dinput8.dll
    name: 모드로더 패치
sources:
  - name: Brabb3l/kfc-parser
    url: https://github.com/Brabb3l/kfc-parser
---

인슈라오디드의 모드들은 `dinput8.dll` 로더를 통해 게임에 로드됩니다.  
로더는 모드마다 따로 받을 필요가 없고, 게임 폴더에 한 번만 넣으면 됩니다.

### 설치 방법

1. Steam 라이브러리에서 **Enshrouded** 우클릭 → **관리** → **로컬 파일 탐색**을 눌러 게임 폴더로 이동합니다.
2. 오른쪽 **다운로드** 버튼으로 `dinput8.dll`을 받아 게임 폴더에 넣습니다.
3. 이후 각 모드 게시글의 설치 방법을 따라 `mods` 폴더에 모드를 넣습니다.
4. 게임을 실행해 모드가 정상적으로 로드되는지 확인합니다.

#### 설치 후 폴더 구조

```text
Enshrouded/                  (게임 폴더)
├── enshrouded.exe
├── dinput8.dll              (모드로더 패치)
└── mods/                    (모드 파일을 넣는 곳)
```

**되돌리기**: 게임이 실행되지 않거나 원래 상태로 돌아가고 싶다면 게임 폴더의 `dinput8.dll`을 삭제하면 됩니다.

**참고**: 저장소에 포함된 `dinput8.dll`을 사용합니다. 최신 버전은 [Brabb3l/kfc-parser](https://github.com/Brabb3l/kfc-parser) 릴리스에서 받을 수 있습니다.
