export const channels = [
  { id: 'dingtalk', name: '钉钉', icon: 'ding', state: 'active' },
  { id: 'feishu', name: '飞书', icon: 'feishu', state: 'planned' },
] as const
export type Channel = typeof channels[number]['id']
