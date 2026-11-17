import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  AuthError,
  currentUser,
  deliveryConfigured,
  unverifiedRegistration,
  handleAuth,
} from '@/lib/auth';
import { unseal } from '@/lib/crypto';
// 初始化状态与配置权限由服务端检查，不能依赖页面是否显示按钮。
import { installationRequired, installationToken, isSiteAdministrator } from '@/lib/installation';
import { handleMailSettings } from '@/lib/mail-admin';
import { handleModelSettings } from '@/lib/model-admin';
import { savedModel } from '@/lib/model-config-store';
import { withModel } from '@/lib/model-runtime';
import { ModelConfigurationError } from '@/lib/model-settings';
import { privacyInfo } from '@/lib/privacy';
import {
  withOwner,
  dataDir,
  listWorkspaces,
  getWorkspace,
  saveWorkspace,
  mutateWorkspace,
  insertChunks,
  getChunks,
  deleteWorkspace,
  getProfile,
  saveProfile,
} from '@/lib/store';
import {
  profileSchema,
  emptyProfile,
  checkEligibility,
  eligibilityFingerprint,
} from '@/lib/eligibility';
import { analyze, answer } from '@/lib/ai';
import { WebReadError } from '@/lib/web';
import { importNotice } from '@/lib/import-notice';
import { calendar, draftTasks, splitChunks, normalizeDate } from '@/lib/core';
import { newWorkspace } from '@/lib/workspace';
import { reconcileFields } from '@/lib/reconcile';
import type { Message } from '@/lib/types';

// 接口依赖文件系统、数据库和系统解析工具，必须运行在 Node.js 环境。
export const runtime = 'nodejs';
// 业务响应随当前登录用户变化，禁止静态生成。
export const dynamic = 'force-dynamic';
// 待办修改只接收标题、日期、状态和确认标记，不能改变归属或任意字段。
const taskSchema = z.object({
  title: z.string().trim().min(1).max(600).optional(),
  date: z.string().max(40).optional(),
  status: z.enum(['todo', 'doing', 'done']).optional(),
  confirmed: z.boolean().optional(),
});
// 统一生成不缓存的 JSON 响应，避免浏览器或代理复用其他会话的数据。
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });

/**
 * 处理应用业务接口。先检查请求来源和会话，再在用户上下文内执行资料操作。
 * 上传与重新整理在事务中同步正文和索引；文件读取、问答和日历均先验证事项归属。
 * 公开错误仅返回可理解的业务提示，配置、密钥和内部异常细节不进入响应。
 */
async function handler(request: Request, context: { params: Promise<{ parts: string[] }> }) {
  try {
    // 当前版本路由参数是 Promise，必须等待后再拆分路径。
    const { parts } = await context.params;
    // 路径依次对应资源、事项 ID、操作和文件或字段 ID。
    const [resource, id, action, itemId] = parts;
    // 同一路径根据 HTTP 方法区分读取、创建、修改和删除。
    const method = request.method;
    // 写操作额外核对来源，减少其他站点借用登录 Cookie 发起修改。
    if (method !== 'GET') {
      // 读取浏览器请求来源，和当前 Host 比较。
      const origin = request.headers.get('origin');
      if (origin && new URL(origin).host !== request.headers.get('host'))
        return json({ error: '请求来源不匹配' }, 403);
    }
    // 注册或登录前也能了解数据处理方式；该接口不提供任何用户资料或配置秘密。
    if (resource === 'privacy' && parts.length === 1) {
      if (method !== 'GET') return json({ error: '请求方法不支持' }, 405);
      return json(privacyInfo(await savedModel()));
    }
    // 状态接口只提供登录状态与邮箱渠道，不公开服务密钥和模型参数。
    if (resource === 'status' && method === 'GET') {
      // 身份仅从有效会话读取，不能采信客户端指定的用户 ID。
      const user = await currentUser(request);
      const setupRequired = await installationRequired();
      // 首次访问由网站运行账号生成本地密钥，公开响应中不包含密钥内容。
      if (setupRequired) await installationToken();
      return json({
        auth: !user,
        user: user ? { ...user, isAdmin: await isSiteAdministrator(user.id) } : null,
        setupRequired,
        delivery: await deliveryConfigured(),
        unverifiedRegistration: unverifiedRegistration(),
      });
    }
    // 注册、登录和找回交给账号模块，业务资料接口仍需单独验证登录。
    if (resource === 'auth' && method === 'POST') return await handleAuth(request, id);
    // 配置接口自行校验当前账号的部署管理员权限，并只返回脱敏结果。
    if (resource === 'settings' && id === 'mail' && !action)
      return await handleMailSettings(request);
    if (resource === 'settings' && id === 'model' && !action)
      return await handleModelSettings(request);
    // 身份仅从有效会话读取，不能采信客户端指定的用户 ID。
    const user = await currentUser(request);
    // 未登录时立即停止，不进入任何事项、文件或个人资料查询。
    if (!user) throw new AuthError();
    // 后续事项、文件、索引和问答均在该用户范围内读取。
    const execute = async () => {
      // 个人资料接口没有可由前端指定的用户 ID，固定操作当前账号。
      if (resource === 'profile' && !id) {
        // 当前用户没有资料时返回全空结构，不回退到其他账号。
        if (method === 'GET') return json((await getProfile()) || emptyProfile());
        if (method === 'PUT')
          return json(
            await saveProfile({
              ...profileSchema.parse(await request.json()),
              updatedAt: new Date().toISOString(),
            }),
          );
      }
      // 没有事项 ID 的集合接口只列出或创建当前用户的事项。
      if (resource === 'workspaces' && !id) {
        // 列表查询已经由用户上下文限制归属。
        if (method === 'GET') return json(await listWorkspaces());
        if (method === 'POST') {
          // 创建接口只接收事项名称，资料必须通过上传入口写入。
          const body = z
            .object({ title: z.string().trim().min(1).max(120).optional() })
            .strict()
            .parse(await request.json());
          // 创建全空事项，只使用用户提交名称或默认名称。
          const workspace = newWorkspace(body.title || '新的校园事项');
          // 数据库写入时绑定当前账号归属。
          await saveWorkspace(workspace);
          // 初始文档为空，建立空索引结构，不添加示例资料。
          await insertChunks(workspace.id, workspace.documents.flatMap(splitChunks));
          // 创建成功返回新事项和 201 状态。
          return json(workspace, 201);
        }
      }
      // 拒绝未定义资源路径，避免误进入事项分支。
      if (resource !== 'workspaces' || !id) return json({ error: '接口不存在' }, 404);
      // 任何事项操作开始前，先验证该事项属于当前用户。
      const workspace = await getWorkspace(id);
      // 资格核对仅使用当前事项通知和当前账号个人条件。
      if (action === 'eligibility') {
        // 未填写资料保持为空，缺失条件不能按默认符合处理。
        const profile = (await getProfile()) || emptyProfile();
        if (method === 'GET')
          return json({
            result: workspace.eligibility || null,
            stale: Boolean(
              workspace.eligibility &&
              workspace.eligibility.fingerprint !== eligibilityFingerprint(workspace, profile),
            ),
          });
        if (method === 'POST') {
          z.object({})
            .strict()
            .parse(await request.json());
          // 在数据库锁外执行耗时核对，保存时再验证输入指纹。
          const result = await checkEligibility(workspace, profile);
          return json(
            await mutateWorkspace(id, async (current) => {
              if (
                result.fingerprint !==
                eligibilityFingerprint(current, (await getProfile()) || emptyProfile())
              )
                // 核对期间输入变化时拒绝保存旧结论。
                throw new Error('个人条件或通知已更新，请重新核对');
              // 指纹一致后才把结果写入当前事项。
              current.eligibility = result;
            }),
          );
        }
      }
      // 无附加操作的读取请求返回已经通过归属校验的事项。
      if (!action && method === 'GET') return json(workspace);
      // 删除范围只包含当前事项及其关联资料。
      if (!action && method === 'DELETE') {
        // 先在事务中删除数据库事项与索引，成功后再清理原文件。
        await deleteWorkspace(id);
        // 数据库删除成功后再清理当前事项的原文件，避免事务失败却先删掉文件。
        await Promise.all(
          workspace.documents
            .filter((doc) => doc.path)
            .map((doc) =>
              unlink(path.join(dataDir, 'uploads', path.basename(doc.path))).catch(() => undefined),
            ),
        );
        // 操作完成后只返回成功标记。
        return json({ ok: true });
      }
      // 文件、粘贴正文和网页链接共用通知导入入口。
      if (action === 'documents' && method === 'POST') {
        // 先检查请求总体积，为二十兆文件预留表单开销。
        if (+request.headers.get('content-length')! > 22 * 1024 * 1024)
          return json({ error: '文件超过 20 MB，请压缩后重试' }, 413);
        // 解析多部分表单，后续根据用户提供的来源选择导入方式。
        const form = await request.formData();
        return json(await importNotice(workspace, form));
      }
      // 原文件读取必须位于已经校验归属的事项内。
      if (action === 'files' && method === 'GET') {
        // 文件 ID 只能从当前事项实际文档中查找。
        const doc = workspace.documents.find((document) => document.id === itemId);
        // 不属于当前事项的文件不尝试读取磁盘。
        if (!doc) return json({ error: '文件不存在' }, 404);
        // 没有原文件的旧资料直接按页返回已保存正文。
        if (!doc.path)
          return new Response(doc.pages.join('\n\n—— 下一页 ——\n\n'), {
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        // 文件路径只取数据库已保存文件名，读出密文后验证并解密。
        const bytes = unseal(
          await readFile(path.join(dataDir, 'uploads', path.basename(doc.path)), 'utf8'),
        );
        // 返回原始格式字节，并使用私有且禁止缓存的响应头。
        return new Response(new Uint8Array(bytes), {
          headers: {
            'Content-Type': doc.mime,
            'Cache-Control': 'private, no-store',
            'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(doc.name)}`,
          },
        });
      }
      // 重新整理只针对当前事项已有文档，不接收任意新文件路径。
      if (action === 'reanalyze' && itemId && method === 'POST') {
        z.object({})
          .strict()
          .parse(await request.json());
        // 从当前授权事项找到需要重试的原文快照。
        const document = workspace.documents.find((doc) => doc.id === itemId);
        // 无此文档时停止，不尝试跨事项查找。
        if (!document) throw new Error('通知不存在');
        // 整理要求并生成检索片段，外部服务异常时保留基础提取和警告。
        const analysis = await analyze(document);
        return json(
          await mutateWorkspace(id, async (current) => {
            // 只取这份通知旧字段，其他文档要求保持原样。
            const previous = current.fields.filter((field) => field.source.documentId === itemId);
            // 重试不能覆盖用户确认的字段，也不能重置已编辑的待办与完成状态。
            const replacement = reconcileFields(previous, analysis.fields);
            current.fields = [
              ...current.fields.filter((field) => field.source.documentId !== itemId),
              ...replacement,
            ];
            // 保存此次实际处理方式，不伪装服务成功。
            current.extractionMode = analysis.mode;
            // 只更新本次通知状态，再汇总所有文档，不能清掉其他通知仍存在的警告。
            const updatedDocument = current.documents.find((doc) => doc.id === itemId);
            if (updatedDocument) updatedDocument.analysisWarning = analysis.warning;
            current.analysisWarning =
              current.documents
                .map((doc) => doc.analysisWarning)
                .filter(Boolean)
                .join('') || undefined;
            // 问答和重新整理的索引都固定取当前用户当前事项。
            const chunks = await getChunks(id);
            // 只替换当前文档索引，保留同事项其他通知的片段。
            await insertChunks(id, [
              ...chunks.filter((chunk) => chunk.documentId !== itemId),
              ...analysis.chunks,
            ]);
          }),
        );
      }
      // 问答只使用当前事项资料，不能由问题指定其他账号数据。
      if (action === 'ask' && method === 'POST') {
        // 问题去除首尾空白，并限制为二至一千五百个字符。
        const { question } = z
          .object({ question: z.string().trim().min(2).max(1500) })
          .parse(await request.json());
        // 问答和重新整理的索引都固定取当前用户当前事项。
        const chunks = await getChunks(id);
        // 未填写资料保持为空，缺失条件不能按默认符合处理。
        const profile = (await getProfile()) || emptyProfile();
        // 只有完成结构和来源校验的结果才进入历史保存函数。
        const save = (result: Omit<Message, 'id' | 'role'>) =>
          mutateWorkspace(id, (current) => {
            // 问题和完整回答一起写入当前事项历史。
            current.messages.push(
              { id: randomUUID(), role: 'user', text: question },
              { id: randomUUID(), role: 'assistant', ...result },
            );
            // 每个事项最多保留最近六十条消息，控制正文大小。
            current.messages = current.messages.slice(-60);
          });
        // 流式请求逐步发送进度和正文，最终才保存完整回答。
        if (new URL(request.url).searchParams.get('stream') === '1') {
          // 取消生成会中断上游请求；只有引用校验通过的完整回答才写入数据库。
          // 为本次回答建立独立取消信号。
          const abort = new AbortController();
          // 浏览器断开连接时同步取消上游生成请求。
          request.signal.addEventListener('abort', () => abort.abort(), { once: true });
          // 流式事件统一编码为 UTF-8，支持中文。
          const encoder = new TextEncoder();
          // 记录流是否已关闭，避免取消与结束同时重复关闭。
          let closed = false;
          // 使用标准流向浏览器推送 SSE 事件。
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              // 所有事件通过同一入口发送，关闭或取消后不能继续写入。
              const send = (event: unknown) => {
                if (!closed && !abort.signal.aborted)
                  controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
              };
              // 异步流任务显式绑定已验证用户，不能丢失数据隔离上下文。
              void withOwner(user.id, async () => {
                try {
                  // 只提供当前授权索引、原文、个人资料和事项字段。
                  const result = await answer(question, chunks, workspace.documents, {
                    fields: workspace.fields,
                    tasks: workspace.tasks,
                    profile,
                    analysisWarning: workspace.analysisWarning,
                    signal: abort.signal,
                    onEvent: send,
                  });
                  // 完成时再检查取消，已取消回答不写入历史。
                  abort.signal.throwIfAborted();
                  // 校验成功且未取消时保存回答，再通知页面刷新。
                  send({ type: 'result', workspace: await save(result) });
                } catch (error) {
                  // 用户主动取消时不再发送错误事件。
                  if (!abort.signal.aborted)
                    send({
                      type: 'error',
                      message:
                        error instanceof Error && /[\u4e00-\u9fff]/.test(error.message)
                          ? error.message
                          : '本次问答未完成，请稍后重试。',
                    });
                } finally {
                  // 只有尚未关闭的流才执行结束操作。
                  if (!closed) {
                    // 先更新关闭标记，阻止后续异步回调继续写入。
                    closed = true;
                    // 向浏览器声明流已经正常结束。
                    controller.close();
                  }
                }
              });
            },
            cancel() {
              // 先更新关闭标记，阻止后续异步回调继续写入。
              closed = true;
              // 取消上游生成，停止后续工具与网络请求。
              abort.abort();
            },
          });
          return new Response(body, {
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-store, no-transform',
              'X-Accel-Buffering': 'no',
            },
          });
        }
        return json(
          await save(
            await answer(question, chunks, workspace.documents, {
              fields: workspace.fields,
              tasks: workspace.tasks,
              profile,
              analysisWarning: workspace.analysisWarning,
            }),
          ),
        );
      }
      // 采用草稿必须由用户操作触发，问答工具本身不会写清单。
      if (action === 'adopt-plan' && method === 'POST') {
        // 客户端只提交消息 ID，不能上传任意任务；采用前重新检查要求是否已更新。
        // 页面只提交已保存回答 ID，不允许上传自造草稿任务。
        const { messageId } = z.object({ messageId: z.uuid() }).parse(await request.json());
        return json(
          await mutateWorkspace(id, (current) => {
            // 只查当前事项的助手回答，不能采用其他事项内容。
            const message = current.messages.find(
              (item) => item.id === messageId && item.role === 'assistant',
            );
            // 没有已保存草稿时要求重新生成。
            if (!message?.proposals?.length) throw new Error('行动草稿不存在，请重新生成');
            // 已采用的回答不重复添加，接口重试也不会产生重复任务。
            if (message.adopted) return;
            // 按最新要求重新生成参考草稿，检查旧回答是否已经过期。
            const fresh = new Map(
              draftTasks(current.fields, []).map((task) => [task.fieldId, task]),
            );
            // 逐条检查已保存建议，不能整包信任旧结果。
            for (const task of message.proposals) {
              // 已有相同来源字段的待办时跳过，保留用户编辑和完成状态。
              if (current.tasks.some((existing) => existing.fieldId === task.fieldId)) continue;
              // 查找当前要求对应的最新建议。
              const latest = fresh.get(task.fieldId);
              // 来源、标题或日期变化后拒绝采用旧草稿。
              if (!latest || latest.title !== task.title || latest.date !== task.date)
                throw new Error('通知要求已更新，请重新生成草稿后加入清单');
              // 加入后的草稿仍需用户确认，不能直接作为已确认截止时间。
              current.tasks.push({ ...task, confirmed: false });
            }
            // 全部任务检查通过后标记本回答已经采用。
            message.adopted = true;
          }),
        );
      }
      // 直接生成清单仍使用当前要求，并跳过已经生成的字段。
      if (action === 'tasks' && method === 'POST')
        return json(
          await mutateWorkspace(id, (current) => {
            // 追加未生成过的建议，原有任务状态保持原样。
            current.tasks.push(...draftTasks(current.fields, current.tasks));
          }),
        );
      // 单个待办更新只允许 taskSchema 声明的字段。
      if (action === 'tasks' && itemId && method === 'PATCH') {
        // 校验更新数据，不允许写入任意业务结构。
        const patch = taskSchema.parse(await request.json());
        return json(
          await mutateWorkspace(id, (current) => {
            // 任务必须存在于当前已授权事项中。
            const task = current.tasks.find((item) => item.id === itemId);
            // 任务已删除或不属于此事项时停止。
            if (!task) throw new Error('任务不存在');
            // 先构造修改预览，合法性检查通过才更改保存对象。
            const preview = { ...task, ...patch };
            // 复用日历日期校验，拒绝无法导出的错误日期。
            if (preview.date) calendar([{ ...preview, confirmed: true }], current.title);
            // 检查通过后才把允许字段应用到任务。
            Object.assign(task, patch);
          }),
        );
      }
      // 批量确认由用户明确操作触发，只影响当前事项已有任务。
      if (action === 'confirm-tasks' && method === 'POST')
        return json(
          await mutateWorkspace(id, (current) => {
            current.tasks.forEach((task) => {
              // 标记用户已经核对该任务，之后可进入日历导出。
              task.confirmed = true;
            });
          }),
        );
      // 要求修订只修改正文值和确认状态，原文来源保留。
      if (action === 'fields' && itemId && method === 'PATCH') {
        const patch = z
          .object({ value: z.string().trim().min(1).max(600), confirmed: z.boolean() })
          .parse(await request.json());
        return json(
          await mutateWorkspace(id, (current) => {
            // 字段必须位于当前事项中，不跨账号或事项查找。
            const field = current.fields.find((item) => item.id === itemId);
            // 字段已失效或不存在时拒绝修改。
            if (!field) throw new Error('字段不存在');
            // 应用经过校验的修订内容和用户确认标记。
            Object.assign(field, patch);
            // 时间字段重新按修订正文标准化，不保留已经不匹配的旧日期。
            if (field.type === 'date') field.date = normalizeDate(patch.value);
          }),
        );
      }
      // 日历只从当前用户当前事项的任务生成。
      if (action === 'calendar' && method === 'GET') {
        // 读取用户选择导出的任务 ID，未选择时包含当前事项全部任务。
        const selected = new URL(request.url).searchParams.getAll('task');
        // 筛选只发生在当前事项任务集合内。
        const tasks = workspace.tasks.filter(
          (task) => selected.length === 0 || selected.includes(task.id),
        );
        // 至少有一项已确认且有日期的任务才能下载日历。
        if (!tasks.some((task) => task.confirmed && task.date))
          throw new Error('请先确认至少一个带日期的任务');
        // 生成标准 ICS 并以附件返回，不把未确认任务写入日历。
        return new Response(calendar(tasks, workspace.title), {
          headers: {
            'Content-Type': 'text/calendar; charset=utf-8',
            'Content-Disposition': 'attachment; filename="zhiqi-calendar.ics"',
            'Cache-Control': 'no-store',
          },
        });
      }
      // 未命中的资源或操作明确返回 404。
      return json({ error: '接口不存在' }, 404);
    };
    // 同一请求同时固定账号归属与模型配置，二者都不能使用全局可变状态。
    return await withModel(await savedModel(), () => withOwner(user.id, execute));
  } catch (error) {
    // 只返回固定的配置验证提示，不暴露 Key、地址鉴权串或厂商响应正文。
    if (error instanceof ModelConfigurationError) return json({ error: error.message }, 502);
    // 网络故障保留固定代号，客户端可尝试公开网页的浏览器备用读取，不把参数或鉴权错误当作故障重试。
    if (error instanceof WebReadError) return json({ error: error.message, code: error.code }, 503);
    // 账号模块的业务错误保留其明确状态码。
    if (error instanceof AuthError) return json({ error: error.message }, error.status);
    // 字段校验失败只提示输入格式，不泄露内部校验对象。
    if (error instanceof z.ZodError)
      return json({ error: '输入格式有误，请检查内容长度和必填项' }, 400);
    // 未知抛出值也转换成统一可展示提示。
    const message = error instanceof Error ? error.message : '操作失败，请重试';
    // 非中文内部异常不直接公开给页面。
    if (!/[\u4e00-\u9fff]/.test(message)) {
      // 日志只记录错误类别，不打印密码、原文或连接信息。
      console.error('API failure', error instanceof Error ? error.name : 'Unknown');
      return json({ error: '服务暂时不可用，请稍后重试' }, 503);
    }
    // 明确中文业务错误按不存在或参数错误返回。
    return json({ error: message }, message.includes('不存在') ? 404 : 400);
  }
}

// 五种请求方法共用同一套来源检查、会话校验和用户范围处理。
export { handler as GET, handler as POST, handler as PUT, handler as PATCH, handler as DELETE };
