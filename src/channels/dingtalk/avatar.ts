import { AvatarProxy as BitmapProxy, type Transport } from '../../im-core/avatar-proxy.ts'
export { requestAvatar } from '../../im-core/avatar-proxy.ts'
export const avatarPrefix = '/orchestrator/api/dingtalk/avatar/'
export const allowedAvatarHosts = ['static-legacy.dingtalk.com', 'static.dingtalk.com'] as const
/** Binds the shared bitmap proxy to the channel CDN and legacy panel path. */
export class AvatarProxy extends BitmapProxy {
  constructor(signal: AbortSignal, io?: Transport, now?: () => number) {
    super(signal, io, now, new Set(allowedAvatarHosts), avatarPrefix)
  }
}
