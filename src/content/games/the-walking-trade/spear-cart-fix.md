---
slug: 나무-창-카트-개선-모드
legacySlug: 더-워킹-트레이드-나무-창-카트-개선-모드
order: 3
title: 나무 창 카트·선반 개선 모드
summary: 나무 창을 손님 카트·바구니에 담거나 매장 선반에 진열할 수 없는 버그를 런타임에서 수정
versionDate: 2026-11-26
downloadCount: 0
files:
  - url: /files/the-walking-trade/spear-cart-fix.zip
    name: 버그 수정 모드
---
`나무 창` 은 판매가 가능한 아이템인데 **카트에 담을 수 없습니다.**  
`드롭 데드 독스`에서 `긴급 계약` 으로 주어지는 미션에 나무 창이 있는데 문제는 상점에 카트를 비치하게 되면 **절대로 고객들이 이 나무 창을 구매하지 못하는 치명적인 문제**가 있습니다.  
그래서 나무 창을 계약으로 주어지지 않도록 하거나 아니면 이것을 카트에 담을 수 있도록 하거나 둘 중 하나를 정해야 되는데 나무 창이 판매가 가능한 아이템이라 카트에 담겨지도록 방향을 잡았습니다.  
목표는 고객이 구매 할 수 있도록 하는거라 진열대에 추가할 때는 좀 문제가 있으니 감안하고 사용하기 바랍니다.

### 주요 기능

- **카트 수납 복구**: 손에 든 컨테이너(카트나 상자등등)에 `force_add = true`를 적용해 카트에 나무 창을 정상적으로 담을 수 있습니다.
- **선반 진열 및 세이브 연동**: 매장 선반에 나무 창을 올려둘 수 있으며, 저장 후 다시 불러와도 진열 상태가 유지됩니다.
- **진열 각도·위치 보정**: 기본값 `vertical_pivot = true`로 `2.34m` 길이의 창을 수직으로 세워 진열하며, 수평 배치 시에는 `shelf_center_shift = 1.4m`와 콜라이더 동기화가 적용됩니다.
- **선반당 최대 진열 수**: 기본 `max_per_shelf = 3`개로 설정되어 있습니다.

#### 주의사항 및 설정

- `vertical_pivot = true` 상태에서는 창 길이가 길어 이중 선반의 위쪽 선반을 일부 관통할 수 있습니다. 필요 시 최초 실행 후 생성되는 `BepInEx/config/SpearCartFix.cfg`에서 `vertical_pivot`, `shelf_center_shift`, `max_per_shelf` 값을 취향에 맞게 조정할 수 있습니다.

### 설치 방법

모드 로더가 설치돼 있어야 합니다. [**모드 로더 설치 방법**](/games/더-워킹-트레이드/모드-로더-설치-방법/) 을 참고하세요.  

오른쪽의 **다운로드** 버튼을 눌러 **모드**를 받습니다.  

1. Steam 라이브러리에서 **The Walking Trade** 우클릭 → **관리** → **로컬 파일 탐색**을 선택해 게임 폴더로 이동합니다.
2. `spear-cart-fix.zip`의 압축을 게임 폴더에 그대로 풉니다. (`BepInEx/plugins/SpearCartFix.dll` 하나만 들어 있습니다.)
3. 예전에 `BepInEx/plugins/Spear-cart-fix/` 처럼 다른 이름의 하위 폴더에 `SpearCartFix.dll`을 넣었다면 기존 복사본을 삭제합니다. 같은 DLL이 두 곳에 있으면 BepInEx가 한쪽만 로드해 업데이트가 적용되지 않을 수 있습니다.

#### 설치 후 폴더 구조

```text
The Walking Trade/
├── The Walking Trade.exe
└── BepInEx/
    └── plugins/
        └── SpearCartFix.dll
```
