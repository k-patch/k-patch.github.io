---
slug: 한국어-음성-패치
title: 한국어 음성 패치
summary: 영문 음성을 한국어 음성으로 바꿔 주는 패치입니다 (Station 25개 제외)
versionDate: 2026-12-26
downloadCount: 0
files:
  - url: https://kpatch.dpdns.org/breathedge/Breathedge-KoreanVoice_P.pak
    name: 한국어 음성 패치
sources:
  - name: VoxCPM2
    url: https://huggingface.co/openbmb/VoxCPM2
  - name: Fish Audio Drama 3
    url: https://huggingface.co/fishaudio/drama-3
---

자막은 그대로 두고, 들리는 음성만 한국어로 교체하는 패치 입니다.  
한국어 음성은 **VoxCPM2** 와 **Fish Audio Drama 3** 으로 합성했으며,  
전체 1,347개 중 **정거장 AI(Station) 25개를 제외한 1,322개**가 들어 있습니다.  
제외된 25개 구간은 원본 영문 음성이 그대로 나옵니다.


### 패치 내용

- `Voice/Eng/**` 영문 음성 1,322개를 한국어 음성으로 교체합니다. (패치 pak 내부 2,644개 엔트리)
- 게임 텍스트와 자막은 원래 들어 있는 한국어 그대로 사용하나, 일부는 음성 대화와 맞지 않을 수 있습니다.
- 기본적으로 영문 음성에 싱크가 맞춰있어 플레이시 상황에 따라 동작이 어긋나는 경우가 있습니다. 크게 지장되는 부분은 아니나 약간 거슬릴 수는 있는 점 양해 바랍니다.

### 사용 음성 모델

- **VoxCPM2** (OpenBMB)
- **Fish Audio Drama 3**  

### 설치 방법

1. Steam 라이브러리에서 **Breathedge** 우클릭 → **관리** → **로컬 파일 탐색**을 열어 게임 설치 폴더로 이동합니다.
2. 오른쪽 **다운로드** 버튼으로 `Breathedge-KoreanVoice_P.pak`을 받아 게임 폴더의 `Breathedge/Content/Paks/`에 넣습니다.

#### 설치 후 폴더 구조

```text
Breathedge/ (게임 설치 폴더, Breathedge.exe가 있는 곳)
├── Breathedge.exe
├── Engine/
└── Breathedge/
    └── Content/
        └── Paks/
            ├── pakchunk0-WindowsNoEditor.pak
            └── Breathedge-KoreanVoice_P.pak    (다운받은 패치 파일)
```

**참고**

- 파일명은 반드시 `_P.pak`으로 끝나야 인식되므로 파일명을 변경하면 안됩니다.
