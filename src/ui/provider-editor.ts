import { isPlaceholderKey } from '../core/credential.ts'
import { text, type Run, type UI } from './dom.ts'
import { capability, levels, protocols, wireOption } from './reasoning-ui.ts'
import type { Model, Provider } from '../core/types.ts'
import type { View } from './contract.ts'

export function providerEditor(ui: UI, run: Run) {
  const { el, box, button, input, number, field, checkbox, select, option, disclosure } = ui
  const section = disclosure('供应商与凭据', false, 'section')
  const picker = select('editProvider')
  const edit = button('编辑', () => open(providers.find((p) => p.id === picker.value)))
  const create = button('新增供应商', () => open())
  let armedDelete = ''
  const removeProvider = button(
    '删除供应商',
    async () => {
      const target = picker.value
      if (!target) return
      if (armedDelete !== target) {
        armedDelete = target
        text(removeProvider, '确认删除')
        return
      }
      armedDelete = ''
      text(removeProvider, '删除供应商')
      removeProvider.disabled = true
      await run('delete', { providerId: target })
      removeProvider.disabled = false
    },
    'ghost',
  )
  function disarmDelete() {
    if (!armedDelete) return
    armedDelete = ''
    text(removeProvider, '删除供应商')
  }
  picker.onchange = disarmDelete
  removeProvider.onblur = disarmDelete
  const choose = box('stack', field('管理供应商', picker), box('row', edit, create, removeProvider))
  const host = box('stack')
  section.append(choose, host)
  let providers: View['providers'] = []
  let publicKey: JsonWebKey | undefined
  let clearSecret = () => {}
  let selected: string | undefined
  function update(view: View, changed: boolean) {
    publicKey = view.publicKey ?? publicKey
    const prev = picker.value
    providers = view.providers
    if (changed) {
      picker.replaceChildren(
        ...providers.map((p) => option(p.id, `${p.name} · ${p.id}${p.hasKey ? '' : ' · 缺少凭据'}`)),
      )
      picker.value = providers.find((p) => p.id === prev)?.id ?? providers[0]?.id ?? ''
    }
    if (selected !== view.selection.provider) {
      selected = view.selection.provider
      if (selected && providers.some((p) => p.id === selected)) picker.value = selected
    }
    picker.parentElement!.hidden = !providers.length
    edit.hidden = !providers.length
    removeProvider.hidden = !providers.length
    if (armedDelete && !providers.some((p) => p.id === armedDelete)) disarmDelete()
  }
  function close() {
    clearSecret()
    clearSecret = () => {}
    host.replaceChildren()
    choose.hidden = false
    ;(picker.value ? edit : create).focus()
  }
  function open(original?: View['providers'][number]) {
    choose.hidden = true
    const form = el('form', 'stack')
    form.setAttribute('aria-label', original ? '编辑供应商' : '新增供应商')
    form.method = 'post'
    form.autocomplete = 'off'
    const id = input('id', 'text', original?.id)
    id.readOnly = !!original
    const name = input('name', 'text', original?.name)
    const url = input('baseURL', 'url', original?.baseURL)
    url.readOnly = !!original?.hasKey
    url.placeholder = 'https://api.example.com/v1'
    const protocol = select('protocol', protocols)
    protocol.value = original?.protocol ?? 'chat'
    id.required = name.required = url.required = true
    const win = form.ownerDocument.defaultView!
    const crypto = win.crypto?.subtle
    const key = publicKey
    const credential = input('credential', key && crypto ? 'password' : 'text')
    credential.autocomplete = 'off'
    credential.removeAttribute('maxlength')
    clearSecret = () => {
      credential.value = ''
    }
    const hint = el(
      'p',
      'hint',
      (original?.hasKey
        ? '已配置，留空保留。更换地址需新增供应商。'
        : 'OAuth 或系统密钥链中的密钥无法导入。') +
        (key && crypto ? '可填 API Key（加密传输）或 ${ENV_VAR}。' : '仅支持 ${ENV_VAR}，请勿粘贴明文密钥。'),
    )
    hint.id = 'za-credential-hint'
    credential.setAttribute('aria-describedby', hint.id)
    const clearKey = input('clearCredential', 'checkbox')
    const clearKeyRow = checkbox('清除已保存凭据', clearKey)
    clearKeyRow.hidden = !original?.hasKey
    credential.oninput = () => {
      if (credential.value.trim()) clearKey.checked = false
      clearKey.disabled = !!credential.value.trim()
    }
    form.append(
      box('pair', field('供应商 ID *', id), field('名称 *', name)),
      field('接口地址 *', url),
      field('协议', protocol),
      hint,
      field(key && crypto ? 'API Key 或环境变量引用' : '环境变量引用', credential),
      clearKeyRow,
    )

    const models = box('stack')
    const read = new Map<HTMLDetailsElement, { draft(): Model; updateChoices(): void }>()
    protocol.onchange = () => {
      for (const row of read.values()) row.updateChoices()
    }
    function add(model?: Model) {
      const row = disclosure(model?.id ?? '新模型', !model || original?.models.length === 1, 'card')
      const modelId = input('modelId', 'text', model?.id)
      modelId.required = true
      modelId.oninput = () => {
        text(row.querySelector('summary')!, modelId.value || '新模型')
        updateChoices()
      }
      const alias = input('modelName', 'text', model?.name)
      const context = number('contextWindow', 1024, 10000000, model?.contextWindow ?? 128000)
      const images = input('supportsImages', 'checkbox')
      images.checked = model?.supportsImages ?? false
      const mapping = select('mapping', {
        '': '协议默认',
        effort: 'effort',
        thinking: 'thinking',
        switch: '仅开关（switch）',
        none: '不传推理参数',
      })
      mapping.value = model?.mapping ?? ''
      const supported = el('fieldset')
      const choices = box('row')
      const mappingHint = el('p', 'hint')
      mappingHint.id = `${modelId.id || `za-model-${read.size}`}-mapping`
      supported.append(el('legend', 'hint', '声明推理能力'), choices, mappingHint)
      supported.setAttribute('aria-describedby', mappingHint.id)
      mapping.setAttribute('aria-describedby', mappingHint.id)
      let efforts = model?.efforts.slice() ?? []
      function draft(): Model {
        return {
          id: modelId.value.trim(),
          ...(alias.value.trim() && { name: alias.value.trim() }),
          contextWindow: context.valueAsNumber,
          supportsImages: images.checked,
          efforts,
          ...(mapping.value && { mapping: mapping.value as Model['mapping'] }),
        }
      }
      function updateChoices() {
        const p = protocol.value as Provider['protocol']
        // Probe all declarations so an empty model can still be configured. Preserve
        // imported aliases when saving unrelated changes or switching protocols.
        const probe = { ...draft(), efforts: levels }
        const available = capability(p, probe)
        choices.replaceChildren()
        function explain() {
          text(mappingHint, capability(p, draft()).hint)
        }
        for (const { level, label } of available.options) {
          const aliases = levels.filter((l) => wireOption(p, probe, l).label === label)
          const control = input('efforts', 'checkbox', level)
          control.checked = efforts.some((l) => aliases.includes(l))
          control.onchange = () => {
            const next = control.checked
              ? [...efforts.filter((l) => !aliases.includes(l)), level]
              : efforts.filter((l) => !aliases.includes(l))
            efforts = levels.filter((l) => next.includes(l))
            explain()
          }
          choices.append(checkbox(label, control))
        }
        explain()
      }
      mapping.onchange = updateChoices
      updateChoices()
      const remove = button(
        '移除此模型',
        () => {
          read.delete(row)
          row.remove()
          addModel.focus()
        },
        'ghost',
      )
      row.append(
        box(
          'stack',
          box('pair', field('模型 ID *', modelId), field('显示名', alias)),
          box('pair', field('上下文窗口 *', context), field('推理参数', mapping)),
          supported,
          box('row split', checkbox('支持图片', images), remove),
        ),
      )
      read.set(row, { draft, updateChoices })
      models.append(row)
      if (!model) modelId.focus()
    }
    const addModel = button('添加模型', () => add())
    for (const model of original?.models ?? []) add(model)
    if (!read.size) add()
    const feedback = el('p', 'error')
    feedback.setAttribute('role', 'alert')
    const save = el('button', 'primary', '保存供应商')
    save.type = 'submit'
    const cancel = button('取消', close)
    form.append(models, addModel, feedback, box('row', save, cancel))
    form.addEventListener(
      'invalid',
      (event) => {
        const row = (event.target as HTMLElement).closest('details')
        if (row) row.open = true
      },
      true,
    )
    form.onsubmit = async (event) => {
      event.preventDefault()
      if (save.disabled) return
      const provider: Provider = {
        id: id.value.trim(),
        name: name.value.trim(),
        baseURL: url.value.trim(),
        protocol: protocol.value as Provider['protocol'],
        models: Array.from(read.values(), (item) => item.draft()),
      }
      const current = providers.find((p) => p.id === provider.id)
      if (JSON.stringify(current) !== JSON.stringify(original)) {
        return text(
          feedback,
          original ? '供应商设置已变更，请取消后重新编辑。' : '此供应商 ID 已存在，请改用编辑。',
        )
      }
      const endpoint = URL.canParse(provider.baseURL) ? new URL(provider.baseURL) : undefined
      if (
        !endpoint ||
        !['http:', 'https:'].includes(endpoint.protocol) ||
        endpoint.username ||
        endpoint.password ||
        endpoint.search ||
        endpoint.hash
      ) {
        return text(feedback, '请填写 HTTP(S) 接口地址，不要包含账号、密码、查询参数或片段。')
      }
      if (
        !provider.name ||
        !provider.id ||
        !provider.models.length ||
        provider.models.some((m) => !m.id) ||
        new Set(provider.models.map((m) => m.id)).size !== provider.models.length
      ) {
        return text(feedback, '请填写供应商 ID、名称和至少一个模型，模型 ID 不能重复或留空。')
      }
      const args: Record<string, unknown> = { provider }
      const value = credential.value.trim()
      if (value && !/^\$\{[A-Za-z_]\w*\}$/.test(value) && isPlaceholderKey(value)) {
        clearSecret()
        return text(feedback, '请填写真实的 API Key，不要填写占位符。')
      }
      if (!value && original?.hasKey && clearKey.checked) args.clearCredential = true
      clearSecret()
      save.disabled = true
      form.inert = true
      try {
        if (/^\$\{[A-Za-z_]\w*\}$/.test(value)) args.credential = value
        else if (value) {
          // The MCP service may have restarted and rotated its key while this
          // form was open. Seal with the key it publishes now, not at opening.
          const key = publicKey
          if (!crypto || !key || value.startsWith('${'))
            return text(feedback, '请使用 ${ENV_VAR} 格式引用环境变量。')
          const rsa = await crypto.importKey('jwk', key, { name: 'RSA-OAEP', hash: 'SHA-256' }, false, [
            'encrypt',
          ])
          const sealed = await crypto.encrypt({ name: 'RSA-OAEP' }, rsa, new TextEncoder().encode(value))
          args.sealed = win.btoa(String.fromCharCode(...new Uint8Array(sealed)))
        }
        if (!form.isConnected) return
        if (await run('save', args)) {
          picker.value = provider.id
          close()
        } else text(feedback, '未保存。请检查设置，必要时重新填写凭据。')
      } catch {
        text(feedback, '无法加密凭据，请改用 ${ENV_VAR}。')
      } finally {
        save.disabled = false
        form.inert = false
      }
    }
    host.replaceChildren(form)
    ;(original ? name : id).focus()
  }
  return { section, update, dispose: () => clearSecret() }
}
