---
slug: 짚라인-조준-패치
legacySlug: 테디스-헤이븐-짚라인-조준-패치
order: 2
title: 짚라인 조준 패치
summary: 짚라인으로 이동할 때 조준 판정을 상향 조정하는 패치 입니다.
versionDate: 2026-11-29
files:
  - url: /files/teddys-haven/teddys-haven-zipline-aim.zip
    name: 짚라인 조준 패치
---

기본 짚라인은 먼 거리 또는 사물이나 지형에 가려지면 클릭이 거의 안되는 문제가 있습니다.  
이는 조준 판정이 **반경 0인 단일 광선**이라, 커서가 짚라인 형체에 정확히 얹혀야만 잡히는 문제로 세로로 길게 뻗은 형태의 짚라인을 선택하는건 쉽지 않더라구요.  
이를 완하해서 먼 거리라도 **형체만 보이면 클릭을 할 수 있도록 개선** 하는 패치 입니다.  
원래는 짚라인에 조준 되면 조준점 색상이나 모양이 변하게 하려고 했으나 위젯을 수정해야 되는 부분이라 그냥 제외 했습니다.(일이 약간 커짐)

### 패치 내용

- `BP_Zipline`이 조준할 때 호출하는 트레이스를 `InteractionTrace`(라인)에서 `InteractionSphereTrace`로 바꾸고 `Distance` 앞에 반경 **40uu** 를 넣습니다.

### 설치 방법

1. Steam 라이브러리에서 **Teddy's Haven** 우클릭 → **관리** → **로컬 파일 탐색**으로 게임 설치 폴더를 엽니다.
2. 내려받은 `teddys-haven-zipline-aim.zip`의 압축을 **게임 설치 폴더**에 풉니다.
3. 아래 3개 파일이 들어갔는지 확인합니다.

```
TeddysHaven/ (게임 설치 폴더, TeddysHaven.exe가 있는 곳)
└── TeddysHaven/
    └── Content/
        └── Paks/
            ├── TeddysHaven-Zipline_3_P.pak
            ├── TeddysHaven-Zipline_3_P.utoc
            └── TeddysHaven-Zipline_3_P.ucas
```

압축을 풀었더니 `Paks/` 안에 `TeddysHaven/` 폴더가 또 생겼다면 한 단계 깊게 푼 것이니, 그 폴더를 지우고 위 경로가 되도록 다시 풀면 됩니다.

**게임이 업데이트되면**: 이 패치는 `BP_Zipline` 패키지를 통째로 덮어씁니다. 업데이트로 짚라인 블루프린트가 바뀌면 조준이 어긋나거나 게임이 비정상 종료될 수 있으니, 업데이트 직후에는 `TeddysHaven-Zipline_3_P.*` 3개 파일을 지우고 플레이하세요.
