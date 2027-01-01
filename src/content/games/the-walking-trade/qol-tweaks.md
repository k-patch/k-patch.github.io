---
slug: 편의성-모드
legacySlug: 더-워킹-트레이드-편의성-모드
order: 2
title: 편의성 모드
summary: 반복 작업과 시인성을 개선하는 4가지 편의성 기능을 하나로 묶은 모드입니다
versionDate: 2026-11-26
files:
  - url: /files/the-walking-trade/qol-tweaks.zip
    name: 편의성 모음 모드
---
긴급 계약 보상 확률 향상, 제작 진행 개수 표시, 룰렛 스킵, 직원 작업 자동 재개 4종을 모아놓은 모드 입니다.  
밸런스가 크게 망가지지 않을 정도로만 구현되었습니다.

### 포함 기능 4종

1. **긴급 계약 보상 확률 향상 (`ContractRewardBoost`)**
   - `드롭 데드 독스`에서는 등급이 높을 수록 나올 확률이 낮습니다.  
   `뼈 왕좌 레시피`가 그 중 하나인데 `모든 레시피 해제 도전과제`를 달성하려면 이게 꼭 필요하지만 정말 더럽게 안나옵니다.  
   그래서 `재추첨` 기능을 보완해 재추첨을 할 수록 점차 확률이 올라가도록 설계했습니다. 계약을 완수하면 초기화 됩니다.  
   즉 돈을 많이 쓸수록 높은 등급이 나올 가능성이 높아지는 구조 입니다.
2. **제작 진행 개수 표시 (`CraftProgressCount`)**
   - 제작 할 때 얼마나 남았는지 확인이 안되서 진행바를 `진행 중`/`총 개수`를 직관적으로 확인할 수 있도록 개선했습니다.  

   ![제작 진행 개수 표시 적용 전 화면](/files/the-walking-trade/qol-tweaks/images/CraftProgressCount-before.jpg "적용 전") ![제작 진행 개수 표시 적용 후 화면](/files/the-walking-trade/qol-tweaks/images/CraftProgressCount-after.jpg "적용 후")
3. **룰렛 애니메이션 스킵 (`WheelSkip`)**
   - 룰렛을 돌리는 중에는 시간이 흐르지 않지만 스킵도 안됩니다.  
   사실상 `좋은 고기`의 유일한 사용처인데 답답하기 짝이 없죠. 그렇다고 기브 박사를 클릭하자마자 아무런 모션 없이 스킵하게 되면 이것만 주구 장창 돌리게 되서 밸런스가 붕괴될 위험이 있어 최소한의 안전장치로 회전 직후 약 `3.4`초의 고정 대기 시간은 유지되도록 했습니다.

   ![룰렛 애니메이션 스킵 적용 전 화면](/files/the-walking-trade/qol-tweaks/images/WheelSkip-before.webp "적용 전") ![룰렛 애니메이션 스킵 적용 후 화면](/files/the-walking-trade/qol-tweaks/images/WheelSkip-after.webp "적용 후")
4. **직원 작업 자동 재개 (`StaffAutoResume`)**
   - 하루가 지나면 매 번 직원의 기존 작업을 수동으로 재개하도록 해야 되는데 매우 귀찮고 반복적이죠.  
   그래서 `수색`을 제외하고 모든 직원을 자동으로 알아서 자기 할일 하도록 했습니다.  
   한 가지 기능적 문제가 있는데 **세이브를 불러온 시점에 하루가 지나야 동작**이 되는 문제가 있습니다.

### 설정 파일 (`BepInEx/config/QolTweaks.cfg`)

최초 1회 게임 실행 후 생성되는 `BepInEx/config/QolTweaks.cfg`에서 각 기능을 개별적으로 켜거나 세부 수치를 조절할 수 있습니다.

| 기능 섹션 | 주요 역할 | 비고 |
| :--- | :--- | :--- |
| `ContractRewardBoost` | 긴급 계약 보상 확률 향상 | 활성화/배율 설정 가능 |
| `CraftProgressCount` | 제작 진행 개수 표시 | 활성화 여부 설정 |
| `WheelSkip` | 룰렛 회전 연출 생략 | 후속 대기 약 `3.4`초 유지 |
| `StaffAutoResume` | 직원 작업 자동 재개 | `pay_wage = true` 기본 적용 |

### 설치 방법

모드 로더가 설치돼 있어야 합니다. [**모드 로더 설치 방법**](/games/더-워킹-트레이드/모드-로더-설치-방법/) 을 참고하세요.  

오른쪽의 **다운로드** 버튼을 눌러 **편의성 모음 모드**를 받습니다.  

1. Steam 라이브러리에서 **The Walking Trade** 우클릭 → **관리** → **로컬 파일 탐색**을 선택해 게임 폴더로 이동합니다.
2. `qol-tweaks.zip`의 압축을 게임 폴더에 그대로 풉니다. (`BepInEx/plugins/QolTweaks.dll` 하나만 들어 있습니다.)
3. 예전에 `BepInEx/plugins/Qol-tweaks/` 처럼 다른 이름의 하위 폴더에 `QolTweaks.dll`을 넣었다면 기존 복사본을 삭제합니다. 같은 DLL이 두 곳에 있으면 BepInEx가 한쪽만 로드해 업데이트가 적용되지 않을 수 있습니다.

#### 설치 후 폴더 구조

```text
The Walking Trade/
├── The Walking Trade.exe
└── BepInEx/
    └── plugins/
        └── QolTweaks.dll
```
