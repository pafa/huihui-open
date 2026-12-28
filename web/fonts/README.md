# 会会网页字体

字体来自 Adobe Source Han Sans SC VF 2.005R。本站以 Huihui Sans 为衍生字体内部名称，保留简体中文地区字形和原字体的 250–900 连续字重。[Adobe 官方字库](https://github.com/adobe-fonts/source-han-sans/tree/2.005R/Variable/TTF) · [SIL Open Font License 1.1](./OFL.txt)

浏览器先查找本机安装的官方可变字体。需要下载时，从本站获取 WOFF2。访客首屏、标题、登录和首次提问的固定文字共用小字集 `entry.woff2`（CSS 名称为 Huihui Entry），其余字形由本机字体补足。解题、错题本等页面的正文继续使用按字符分片的 Huihui Sans，按需下载。

## 重建

下载官方标签中的 [SourceHanSansSC-VF.ttf](https://github.com/adobe-fonts/source-han-sans/blob/2.005R/Variable/TTF/SourceHanSansSC-VF.ttf)，在 Python 3.12 环境中执行以下命令。构建脚本校验原文件的 SHA-256，读取当前前端的字符并更新本目录。产品运行时只读取预制文件。

```sh
python -m pip install fonttools==4.59.2 brotli==1.1.0
python scripts/build_fonts.py /path/to/SourceHanSansSC-VF.ttf
```

| 原始文件 | SHA-256 |
| --- | --- |
| SourceHanSansSC-VF.ttf | `68f866374d8ff04d2103c5b2907f1cab2dbec91ac0fb6ad0b801c6db0c1faa80` |
| Adobe LICENSE.txt（本目录 OFL.txt） | `fcac737e761ec63dbfbdce11030a1780161920d80315edba9c8beff1c2bac5a2` |
