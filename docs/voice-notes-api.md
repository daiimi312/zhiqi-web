# 会议速记 API

会议录音属于当前事项。事项所有者或现任队长可以上传、重试、编辑、应用和删除未应用的速记。拥有该事项访问权限的其他成员可以查看列表、播放录音以及查看转写成功的文字。教师或站点管理员的身份本身不授予事项访问权。成员离队或失去事项权限后，访问返回 404。管理操作对只读成员返回 403。

## 语音转写配置

管理员通过 `GET /api/settings/model` 读取 `asrProtocol`、`asrBaseUrl`、`asrModel` 和布尔值 `hasAsrApiKey`。`PUT /api/settings/model` 沿用 `{currentPassword, model}`，在 `model` 对象下可传 `asrProtocol`、`asrBaseUrl`、`asrModel`、`asrApiKey`。从未设置协议的旧配置默认使用 `openai-transcriptions`。基础地址填到 API 前缀，系统去掉尾斜杠后拼接所选协议的接口路径。直接填写完整接口地址会被拒绝。

密钥在服务端加密保存。协议与地址均相同且密钥留空时沿用旧值。更换地址或协议需要重新填写密钥。把地址和模型同时置空且密钥留空可清除 ASR 设置。旧客户端省略全部 ASR 字段时保留现有设置。站点尚未保存 ASR 字段时，可用应用进程环境变量 `ASR_BASE_URL`、`ASR_MODEL`、`ASR_API_KEY` 一起提供后备配置，并用可选的 `ASR_PROTOCOL` 选择协议。已保存的 ASR 配置优先，环境变量不覆盖旧站点保存的协议。原模型验证和部署初始化沿用现有流程，ASR 为可选配置。

| `asrProtocol` | 请求路径及格式 | 同步响应文字 | 知期原音频上限 |
| --- | --- | --- | --- |
| `openai-transcriptions` | `POST /audio/transcriptions`，multipart `file`、`model`，默认另带 `language=zh`、`response_format=json` | `text` | 20 MiB |
| `qwen-chat` | `POST /chat/completions`，JSON `messages[0].content[0].input_audio.data`，`stream: false` | `choices[0].message.content`，字符串或文本片段数组 | 10 MiB |
| `dashscope-native` | `POST /services/aigc/multimodal-generation/generation`，JSON `input.messages[0].content[0].audio` | `output.choices[0].message.content`，字符串或文本片段数组，兼容 `output.text` | 10 MiB |

Qwen 两种协议都使用音频 MIME 对应的 Base64 Data URL 和 `asr_options`（`language: "zh"`、`enable_itn: false`）。Qwen Chat 的选项在顶层，DashScope 原生在 `parameters` 内。API Key 和基础地址须属于同一个地域及可用的工作空间。服务商可能按十进制 MB 限制文件大小，并另有时长或格式限制。接近上限时可分段上传，兼容性优先使用 WAV 或 MP3。本接口使用 Qwen3-ASR-Flash 同步转写。[阿里云录音文件识别](https://help.aliyun.com/zh/model-studio/recording-file-recognition-qwen)、[QwenCloud Qwen-ASR API](https://docs.qwencloud.com/api-reference/speech-recognition/qwen-asr/api-reference)

地址必须是公网 HTTPS，禁止跟随重定向。自定义地址使用经过校验的公网解析结果发起连接。单次请求超时 90 秒。音频在转写时发送给已配置的 ASR，应用速记时经现有文字整理流程处理，可能调用站点配置的语言模型。

### 可选预设

前端可从 `lib/model-options.ts` 读取公开的 `asrPresets`（`id`、`name`、`protocol`、`baseUrl`、`model`）和按协议返回字节数的 `asrUploadLimits`。预设的 `protocol`、`baseUrl` 和 `model` 分别填入设置的 `asrProtocol`、`asrBaseUrl` 和 `asrModel`。预设为客户端选项，无需提交 `asrProvider`。

| 预设 | 基础地址示例 | 模型示例 |
| --- | --- | --- |
| OpenAI | `https://api.openai.com/v1` | `gpt-transcribe`，旧配置仍可填写 `whisper-1` |
| Groq | `https://api.groq.com/openai/v1` | `whisper-large-v3` |
| 硅基流动 | `https://api.siliconflow.cn/v1` | `FunAudioLLM/SenseVoiceSmall` |
| Mistral | `https://api.mistral.ai/v1` | `voxtral-mini-transcribe-3-0` |
| Qwen 兼容 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | `qwen3-asr-flash` |
| DashScope 原生 | `https://ap-southeast-1.maas.qwencloudapi.com/api/v1` | `qwen3-asr-flash` |
| faster-whisper 兼容服务、自定义 | 部署方提供的 HTTPS 基础地址 | 服务端公布的模型名 |

Qwen 兼容也可使用控制台提供的 `https://{WorkspaceId}.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`，原生接口使用控制台对应的 `/api/v1` 基础地址。硅基流动使用其文档声明的 `file` 和 `model`，Voxtral 使用原生 JSON 返回格式。OpenAI 新配置优先选择 `gpt-transcribe`。[OpenAI 文件转写](https://developers.openai.com/api/docs/guides/speech-to-text)、[Groq 转写](https://console.groq.com/docs/speech-to-text)、[硅基流动转写](https://docs.siliconflow.cn/docs/api/audio-transcriptions-post)、[Mistral 转写](https://docs.mistral.ai/api/endpoint/audio/transcriptions)

## 事项接口

以下路径使用 `/api/workspaces/:workspaceId/voice-notes` 前缀。Web 用已有登录 Cookie，小程序经 `/api/mobile/workspaces/:workspaceId/voice-notes` 使用 Bearer 令牌；小程序编辑以 `POST` 附 `X-Zhiqi-Method: PATCH` 发送。录音请求保留 multipart 边界，音频响应需按二进制读取。管理员模型设置走现有 Web 接口。

| 方法与后缀 | 请求 | 成功响应 |
| --- | --- | --- |
| `GET /` | 无 | 200 `{notes, uploadLimitBytes}`，按创建时间倒序；`uploadLimitBytes` 为当前 ASR 协议单份上传上限字节数 |
| `POST /` | multipart，必填 `file`，可选 `title`、`durationMs` | 201 `{note}`，初始 `pending` |
| `GET /:noteId/audio` | 可选 `Range: bytes=…` | 200 完整音频，206 单段字节区间，非法范围 416 |
| `PATCH /:noteId` | `{title?, transcript?}`，至少一项 | 200 `{note}`，仅未应用的 `ready` 状态可编辑 |
| `POST /:noteId/retry` | 无 | 202 `{note}`，从 `failed` 或中断状态恢复为 `pending` |
| `POST /:noteId/apply` | JSON `{transcript?}`，无编辑时传 `{}` | 200 `{note, workspace, warning?}` |
| `DELETE /:noteId` | 无 | 200 `{ok: true}`，仅未应用速记 |

各响应中的 `note` 包含 `id`、`title`、`status`、`error`、`transcript`、`durationMs`、`mime`、`size`、`createdAt`、`updatedAt`、`appliedDocumentId`。时间为 ISO 字符串，`durationMs` 是可选录制时长，`size` 是原音频字节数。`error`、`transcript`、`durationMs`、`appliedDocumentId` 无值时为 `null`。`transcript` 只在 `ready` 状态可读。音频和速记响应不进入共享缓存。服务端不返回内部文件路径。

录音上限依协议为 20 MiB 或 10 MiB，按原文件字节数计算。超出上限时返回 413，上传不创建记录。切换到更低上限的协议后，超限录音不能直接重试，旧记录和录音保留。入口支持 WAV、MP3、M4A、WebM、OGG、FLAC，以音频字节特征识别。不同 ASR 服务支持的编码可能不同，上游拒绝时提示转换格式。标题上限 100 字符，未填写为「未命名会议」，转写文字最多 80,000 字符。每个事项最多保存 10 条速记。每个账号每 5 分钟最多发起 12 次上传或重试。

上传与重试均异步执行。列表可轮询 `pending → transcribing → ready/failed`。转写失败时录音保留，可在修复配置或调整服务后使用原录音重试。服务重启导致无本地任务的 `pending` 或 `transcribing` 记录满两分钟后视为中断，可手动重试。后台状态只保存固定中文提示，不转发上游错误正文。

## 补充进纸面要求

应用后新增 `id=voice-note-<noteId>`、`name=会议速记 · <title>`、`sourceKind=meeting-note` 的文本来源。会议速记保留分段原文，返回 `hasOriginalFile: false`。前端按 `sourceKind` 显示会议补充来源，播放原录音使用单独的音频接口。

整理复用语言模型或规则提取、原文引文校验和材料同步。新增要求默认未确认，引文指向本条会议速记的页码与原句。可识别的日期冲突会警示并并列保留，既有官方日期及其确认状态保持。材料和资格等新增条款同样需要人工确认。智能整理异常时尽力按规则处理，保留补充来源并返回 `warning`。返回的事项沿用现有访问角色和附件脱敏 DTO。

来源核验显示「会议速记是补充来源」。教师发布通知或保存通知模板时请使用没有会议速记的通知源稿，含会议速记的事项用于内部协作，发布入口返回 422。

同一条已应用速记重复应用时返回已有补充来源，重复请求不新增文档。为避免悬空引文，已应用速记不可单独编辑、再次写入不同文字或删除，返回 `409 VOICE_NOTE_APPLIED`。删除整个事项时清理对应速记和录音。原通知文档与附件在应用时保持原样。

## 常用错误与前端处理

| HTTP | `code` | 含义 |
| --- | --- | --- |
| 422 | `ASR_NOT_CONFIGURED`、`ASR_INVALID_CONFIG` | 转写配置缺失或无效，上传不创建记录，可引导联系管理员 |
| 400 / 413 / 415 | `VOICE_AUDIO_FORM_REQUIRED`、`VOICE_AUDIO_REQUIRED`、`VOICE_AUDIO_TOO_LARGE`、`VOICE_AUDIO_UNSUPPORTED` | 表单、缺少文件、大小或类型问题 |
| 403 / 404 | `VOICE_NOTE_FORBIDDEN`、`VOICE_NOTE_NOT_FOUND`、`VOICE_AUDIO_MISSING` | 无管理权限、速记不可访问，或录音文件不可读。事项本身不可见时沿用事项 404 |
| 409 | `VOICE_NOTE_LIMIT`、`VOICE_NOTE_NOT_READY`、`VOICE_NOTE_NOT_RETRYABLE`、`VOICE_NOTE_CHANGED`、`VOICE_NOTE_APPLIED` | 超出数量或当前状态不允许操作。并发编辑需刷新再试 |

参数校验、登录失败、限流和事项权限沿用现有 `{error}` 中文响应。上游认证失败、地址或模型错误、额度或限流、音频编码不支持、空文本、超时等后台失败显示在 `note.error` 中；列表响应保持原结构，无需读取上游状态码或原错误正文。
