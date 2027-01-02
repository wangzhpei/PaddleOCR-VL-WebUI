PaddleOCR-VL WebUI 部署说明（Windows 单机）
==================================================

本文件说明如何把本项目复制到另一台 Windows 电脑上运行。
适用场景：一个人在一台电脑上使用。多人同时访问的限制见第六节。

一、目标机器要求
----------------
1. Windows 10 / 11，64 位
2. NVIDIA 显卡，显存建议 8GB 以上（本项目在 RTX 5060 Ti 16GB 上开发验证）
   显卡驱动需为较新版本。Paddle 3.2 起会自动处理 CUDA / cuDNN，无需单独安装 CUDA Toolkit。
3. 磁盘空间约 12 GB（程序 0.2 GB + 模型 2 GB + 依赖 5 GB + 数据若干）
4. 安装依赖时需要联网一次。模型权重已随包提供，运行时不需再下载。

二、复制哪些、删哪些
--------------------
必须复制：
  webui\        程序本体（app.py、static\ 前端）
  env.bat       环境变量（把模型缓存指向 .\models）
  models\       模型权重，约 2 GB，拷过去就不必联网下载
  requirements.txt
不要复制（体积大 / 与本机绑定 / 是私人资料）：
  .venv\            5 GB，换机器必须重建（内部记录绝对路径和驱动版本）
  webui\uploads\    上传的原始 PDF（私人资料）
  webui\results\    解析结果与导出文件（私人资料，可能几百 MB）
  webui\run.log、webui\server.log、webui\settings.json、webui\uploads\index.json
建议：复制整个目录后手动删掉上面几项，再压缩发送。

三、安装步骤（在目标机器上）
------------------------------------
【推荐】双击 一键启动.bat，然后什么都不用做。
  第一次：用包里的私有 Python 3.11 → 测下载源 → 建 .venv → 按显卡选 Paddle 构建
          → 装依赖 → 体检 → 下识别权重 → 直接打开浏览器
  以后：双击同一个文件，直接启动
  不用装 Python、不用配 PATH、不用管理员权限；整个文件夹删掉就等于卸载。

【手动安装】需要排查问题、或想指定下载源时：
  1. 双击 install.bat（等价于 一键启动.bat 的安装阶段）
     常用参数：install.bat cn（国内源）/ intl（海外源）/ cpu / nopreload / dry
     Python 优先用包内的 .\_py311；该目录缺失时才会去系统里找 3.11，再不行就自动下载一份到 .\_py311
  2. 校验：.venv\Scripts\python.exe install_check.py（加 --preload 连识别一起测）

  如果 .\_py311 被误删且无法联网，可手动把 python-3.11.9-amd64.exe 装到 .\_py311
  （https://mirrors.huaweicloud.com/python/3.11.9/ ，安装时选 InstallAllUsers=0、TargetDir 指向该目录即可）

四、启动
--------
双击 webui\run_webui.bat，浏览器会自动打开 http://127.0.0.1:7860
· 脚本使用相对路径，整个文件夹放在任何盘符、任何目录都能启动（路径含空格也可以）
· 换端口：先设环境变量再启动
    set PADDLEOCR_WEBUI_PORT=8080
    webui\run_webui.bat
· 局域网访问：界面「设置」里打开「允许局域网访问」

五、常见问题
------------
· 双击闪退：看 webui\run.log 最后几行；启动脚本也会在窗口里显示错误码
· 提示显存不足：设置里把 max_pixels 调小，或关闭表格识别、印章识别等可选功能
· 端口被占用：按第四节换端口，或结束旧的 python 进程
· 首次解析较慢：模型首次加载需要十几秒，属正常
· 杀毒软件拦截：把项目目录加入白名单

六、限制（重要）
----------------
· 单用户设计：没有登录，也没有账号隔离，文件列表和结果是全局共享的。
  一个人用没有问题；多人同时用会互相看到、互相覆盖，请不要这样部署。
· 解析任务同一时间只跑一个文件，其余排队。
· 程序重启后任务队列会清空（已完成的结果文件仍然保留）。

七、第三方组件许可
------------------
PaddlePaddle / PaddleOCR / PaddleX：Apache-2.0
Flask、Markdown、python-docx、openpyxl、pypdfium2、zhconv、Pillow、numpy、opencv：各自开源许可
对外分发时请保留各组件的 LICENSE 声明。

八、没有 N 卡 / 用 AMD / 纯在线
------------------------------
· 纯 CPU 或 AMD 机器：装 CPU 版 Paddle，别让它去装 GPU 版
    install.bat cpu nopreload
  扩展名说明：auto 会读 nvidia-smi 判断 CUDA 版本，读不到（AMD、核显、无卡）
  会自动落到 cpu；nopreload 表示不下那 2 GB 识别权重。
· 识别走在线：不需要显存，也不需要识别权重。设置里填 PaddleOCR Access Token
  （aistudio.baidu.com/account/accessToken），引擎选「在线 · PaddleOCR-VL-1.8」，
  顶栏点一下「在线」也能切。每个在线模型每天 20000 页，超了报 429。
· 翻译走在线：百度 / DeepL / Google / OpenAI 兼容，在设置里填各自的 Key；
  Google、DeepL 在国内需要代理，设置里可以填 http://127.0.0.1:7897 或留空跟随系统代理。
· AMD 显卡：Paddle 在 Windows 上没有 ROCm 版本，本地识别只能落 CPU（很慢），
  所以 AMD 机器建议识别走在线；本地翻译（Hy-MT3）用的是自带的 Vulkan 后端，
  AMD 卡可以加速，纯 CPU 也能跑 1.8B，只是慢一些。
· 纯在线机器上「重新识别本页」也会跟着走后端（在线），不会去加载本地模型。
· 首次安装会下什么：CPU 构建只下 Python 依赖（约 1 GB），那 2 GB 识别权重会自动跳过
  （安装脚本看到 cpu 就把 preload 关掉）；识别权重只在「本地识别」真正跑起来时才下载。
· 没 GPU 的机器上误点「本地」识别：程序会直接说明「没有可用的 GPU」并停下，
  不会偷偷去下 2 GB 权重，也不会让 0.9B 的模型在 CPU 上磨半天。
