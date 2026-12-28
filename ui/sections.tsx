import { Button } from "./registry/button"
import { Input } from "./registry/input"
import { Textarea } from "./registry/textarea"
import {
  InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText, InputGroupTextarea,
} from "./registry/input-group"
import { hooks } from "./theme"

function Icon({ name }: { name: string }) {
  return <svg className="icon" aria-hidden="true"><use href={"#" + name} /></svg>
}

export function Navigation() {
  return <>
    <Button id="nav-home" type="button" variant="ghost" aria-label="新提问" title="新提问">
      <Icon name="compose-icon" /><span>新提问</span>
    </Button>
    <Button id="nav-book" type="button" variant="ghost" aria-label="错题本" title="错题本">
      <Icon name="book-icon" /><span>错题本</span><small id="count" hidden />
    </Button>
    <Button id="nav-exam" type="button" variant="ghost" aria-label="上传考卷" title="上传考卷">
      <Icon name="exam-icon" /><span>上传考卷</span>
    </Button>
    <Button id="nav-homework" type="button" variant="ghost" aria-label="批改作业" title="批改作业">
      <Icon name="homework-icon" /><span>批改作业</span>
    </Button>
  </>
}

export function ChangelogNavigation() {
  return <Button asChild variant="ghost">
    <a id="nav-changelog" href="?view=changelog" aria-label="更新日志" title="更新日志">
      <Icon name="history-icon" /><span>更新日志</span>
    </a>
  </Button>
}

export function Login() {
  return <form id="login-form" hidden>
    <div className="guest-login-field">
      <label htmlFor="username">账号</label>
      <Input id="username" name="username" autoComplete="username" autoCapitalize="none"
        spellCheck={false} enterKeyHint="next" maxLength={64} required />
    </div>
    <div className="guest-login-field">
      <label htmlFor="password">密码</label>
      <InputGroup className={hooks.passwordField} aria-label="密码">
        <InputGroupInput id="password" name="password" type="password" autoComplete="current-password"
          enterKeyHint="go" maxLength={1024} required />
        <InputGroupAddon align="inline-end">
          <InputGroupButton id="toggle-password" aria-controls="password" aria-label="显示密码">显示密码</InputGroupButton>
        </InputGroupAddon>
      </InputGroup>
    </div>
    <p id="login-error" role="alert" />
    <Button id="login-submit" className={hooks.primary} type="submit">登录</Button>
  </form>
}

export function Composer() {
  return <form id="composer" className="composer">
    <InputGroup aria-label="提问">
      <label htmlFor="question" className="sr-only">输入题目或学习疑问</label>
      <InputGroupTextarea id="question" maxLength={8000} rows={2} placeholder="写下题目、贴张题图，或聊聊学习方法…" />
      <ol id="attachment" aria-label="待提交题图，按此顺序解读" hidden />
      <p id="compose-error" role="status" hidden />
      <InputGroupAddon className={hooks.composerFooter} align="block-end">
        <div className="attachment-tools">
          <input type="file" id="pick-picture" multiple accept="image/jpeg,image/png,image/webp,image/heic,image/heif" hidden />
          <InputGroupButton id="take-picture" className={hooks.attach} aria-label="拍照提问">
            <Icon name="camera-icon" />拍照
          </InputGroupButton>
          <InputGroupButton id="attach" className={hooks.attach} aria-label="添加题图">
            <svg aria-hidden="true" className="icon" viewBox="0 0 24 24">
              <path d="M4 7.5A2.5 2.5 0 0 1 6.5 5h11A2.5 2.5 0 0 1 20 7.5v10a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5Zm1 9.5 4.5-4.5 3 3 2.5-2.5 4.5 4.5" />
              <circle cx="14.8" cy="9" r="1" />
            </svg>添加题图
          </InputGroupButton>
          <InputGroupButton className={hooks.attach} data-dictate="" aria-label="语音输入" title="语音输入">
            <Icon name="mic-icon" /><span>语音输入</span>
          </InputGroupButton>
          <InputGroupText className={hooks.photoLimit}>最多 8 张</InputGroupText>
        </div>
        <Button type="submit" className={hooks.send} size="icon" aria-label="发送提问" title="发送提问">
          <Icon name="send-icon" />
        </Button>
      </InputGroupAddon>
    </InputGroup>
  </form>
}

export function FollowSend({ disabled }: { disabled: boolean }) {
  return <Button type="submit" className={hooks.followSend} size="icon" disabled={disabled}
    aria-label="发送追问" title="发送追问"><Icon name="send-icon" /></Button>
}

export function ReviewInsights({ open }: { open: boolean }) {
  return <Button type="button" variant="outline" className={hooks.insights} data-insights=""
    aria-controls="rv-statistics" aria-expanded={open}><Icon name="trend-icon" />学习统计</Button>
}

export function RecycleBinLink() {
  return <a className="rv-trash-link" href="#trash">回收站</a>
}

export function ReviewSearch() {
  return <label className="rv-search">
    <Icon name="search-icon" />
    <Input type="search" data-review-search="" aria-label="搜索题目" placeholder="搜题目或知识点" />
  </label>
}

export function ProfileDialog() {
  return <dialog id="profile-dialog" aria-labelledby="profile-title">
    <form id="profile-form">
      <header className="profile-header">
        <div><h2 id="profile-title">个人设置</h2><p>登录账号 <span id="profile-account" /></p></div>
        <Button id="profile-close" type="button" variant="ghost" aria-label="关闭个人设置" autoFocus>
          <Icon name="close-icon" />
        </Button>
      </header>
      <fieldset id="profile-fields" disabled>
        <div className="profile-photo">
          <span id="profile-preview" className="account-initial" aria-hidden="true" />
          <div>
            <Button id="profile-upload" type="button" variant="outline">更换头像</Button>
            <Button id="profile-remove" type="button" variant="ghost" hidden>恢复默认头像</Button>
          </div>
          <input id="profile-file" type="file" accept="image/jpeg,image/png,image/webp" hidden />
        </div>
        <div className="profile-field">
          <label htmlFor="profile-name">显示名称</label>
          <Input id="profile-name" name="nickname" autoComplete="nickname" maxLength={32} />
        </div>
        <div className="profile-field">
          <label htmlFor="profile-stage">学段</label>
          <select id="profile-stage" name="stage">
            <option value="">未设置</option>
            {["小学","初中","高中","大学","其他"].map(stage => <option key={stage}>{stage}</option>)}
          </select>
        </div>
        <div className="profile-field">
          <label htmlFor="profile-bio">个人简介 <small>选填</small></label>
          <Textarea id="profile-bio" name="bio" rows={2} maxLength={120} placeholder="写一句介绍自己的话…" />
        </div>
      </fieldset>
      <details className="activity-notice">
        <summary>学习记录如何使用</summary>
        <p>授权管理员可以查看登录和学习动态，以及题目、图片和回答。内部通知仅使用账号代号、学习动作和处理结果。学生和监护人可联系分配账号的管理员。</p>
      </details>
      <details id="profile-devices">
        <summary>登录设备</summary>
        <ul id="profile-device-list" aria-label="有效登录会话" />
        <p id="profile-device-status" role="status" />
        <Button id="profile-device-refresh" type="button" variant="ghost">刷新设备列表</Button>
      </details>
      <div className="profile-feedback">
        <p id="profile-message" role="status" /><Button id="profile-reload" type="button" variant="ghost" hidden>重新载入</Button>
      </div>
      <footer>
        <Button id="profile-cancel" type="button" variant="ghost">取消</Button>
        <Button id="profile-save" type="submit" disabled>保存</Button>
      </footer>
    </form>
    <dialog id="profile-discard" aria-labelledby="profile-discard-title">
      <h3 id="profile-discard-title">要放弃未保存的修改吗？</h3>
      <div>
        <Button id="profile-continue" type="button" variant="outline" autoFocus>继续编辑</Button>
        <Button id="profile-abandon" type="button" variant="ghost">放弃修改</Button>
      </div>
    </dialog>
  </dialog>
}
