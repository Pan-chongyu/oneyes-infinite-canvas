import { useEffect, useState } from 'react';
import { Copy, LocateFixed, RefreshCw, UserMinus, Users } from 'lucide-react';
import { App, Button, Input, Modal, Select, Space } from 'antd';
import { useShallow } from 'zustand/react/shallow';
import { useThemeStore } from '@/stores/use-theme-store';
import { canvasThemes } from '@/lib/canvas-theme';
import { useCollaborationStore } from '@/stores/canvas/use-collaboration-store';
import { collaborationName, collaborationOperation } from '@/lib/canvas/collaboration-presence';
import { useCopyText } from '@/hooks/use-copy-text';

export function CanvasCollaborationButton({ compact = false, showMembers = true }: { compact?: boolean; showMembers?: boolean } = {}) {
    const theme = canvasThemes[useThemeStore(state => state.theme)];
    const { status, role, invite: defaultInvite, invitations, members = 0, roster = [], error, syncing, assetsPending,
        host, join, pending, connectionMessage, legacy, cancelJoin, removeMember, retry, peers, self, nickname, rename, locatePeer } =
        useCollaborationStore(useShallow(state => ({
            status: state.status, role: state.role, invite: state.invite, invitations: state.invitations, members: state.members,
            roster: state.roster, error: state.error, syncing: state.syncing, assetsPending: state.assetsPending, host: state.host, join: state.join,
            pending: state.pending, connectionMessage: state.connectionMessage, legacy: state.legacy, cancelJoin: state.cancelJoin,
            removeMember: state.removeMember, retry: state.retry, peers: state.peers, self: state.self, nickname: state.nickname,
            rename: state.rename, locatePeer: state.locatePeer,
        })));
    const [open, setOpen] = useState(false);
    const [joinInvite, setJoinInvite] = useState('');
    const [selectedAddress, setSelectedAddress] = useState('');
    const [busy, setBusy] = useState(false);
    const [draftName, setDraftName] = useState('');
    useEffect(() => { if (open) setDraftName(nickname || ''); }, [open, nickname]);
    const { modal, message } = App.useApp();
    const copyText = useCopyText();
    const online = status === 'online', reconnecting = status === 'reconnecting', revoked = status === 'revoked';
    const invite = invitations?.find(item => item.address === selectedAddress)?.invite || defaultInvite;
    const label = revoked ? '协作权限已撤销' : pending ? '等待加入' : reconnecting ? '协作重连中'
        : online ? (syncing ? '同步中' : assetsPending ? '素材待同步' : '协作中') + ' · ' + members + '人' : '协作';
    const color = revoked || error || reconnecting ? theme.collaboration[3] : online ? theme.collaboration[2] : theme.node.text;
    const detail = revoked ? '房主已移除这台设备，已同步的内容仍可在本机打开。'
        : connectionMessage || (reconnecting ? '等待其他成员上线，本机修改会保存。'
            : online ? (role === 'host' ? '你是房主' : '已加入房间') + ' · ' + members + ' 人在线'
                : '共享画布或加入局域网协作');
    const memberColor = (color: number) => theme.collaboration[color % theme.collaboration.length];
    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        try { await action(); }
        catch (reason) { message.error(reason instanceof Error ? reason.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '协作操作失败'); }
        finally { setBusy(false); }
    };
    const saveName = () => {
        if (!rename || busy || draftName === (nickname || '')) return;
        void run(async () => { await rename(draftName); message.success('协作昵称已更新'); });
    };
    if (!window.oneYesDesktop?.collaboration) return null;
    return <>
        <div className="inline-flex min-w-0 items-center gap-2" data-canvas-shortcuts-ignore data-canvas-no-zoom>
            <Button type="text" size="small" aria-label={label} title={detail}
                className={compact ? 'canvas-titlebar-icon relative' : 'canvas-titlebar-button'}
                data-collaboration-status={status === 'revoked' ? 'revoked' : reconnecting ? 'reconnecting' : online ? syncing ? 'syncing' : 'online' : 'offline'}
                icon={reconnecting || (online && syncing) ? <RefreshCw className="size-3.5 motion-safe:animate-spin" /> : <Users className="size-4" />}
                onClick={() => setOpen(true)} style={{ color }}>
                <span className={compact ? 'sr-only' : 'max-w-24 truncate'} role="status" aria-live="polite">{label}</span>
                {compact && (online || reconnecting || revoked || pending) && <span aria-hidden="true" className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-current" />}
            </Button>
            {online && showMembers && <div className="flex max-w-24 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]" aria-label="协作成员标识">
                {roster.filter(member => member.online).map(member => {
                    const peer = peers.find(peer => peer.id === member.id), canLocate = Boolean(peer && locatePeer && (peer.cursor || peer.selected.length));
                    const name = collaborationName(member, roster), own = member.id === self?.id;
                    return <button key={member.id} type="button" data-collaboration-member={member.id}
                        aria-label={(canLocate ? '定位' : '查看') + '协作者 ' + name} title={name + ' · ' + (peer ? collaborationOperation(peer) : '你')}
                        onClick={() => canLocate ? locatePeer?.(member.id) : setOpen(true)}
                        className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-1 text-xs hover:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2"
                        style={{ color: memberColor(member.color) }}>
                        <span className="inline-flex size-5 items-center justify-center text-sm font-semibold" aria-hidden>{Array.from(member.name)[0]}</span>
                        <span className={compact ? 'sr-only' : 'max-w-12 truncate'}>{own ? '你' : name}</span>
                        {peer?.action && <span className="size-1 rounded-full bg-current motion-safe:animate-pulse" />}
                    </button>;
                })}
            </div>}
        </div>
        <Modal title="局域网协作" open={open} onCancel={() => setOpen(false)} footer={null} centered width={500}
            styles={{ body: { maxHeight: 'calc(100dvh - 128px)', overflowY: 'auto' } }} data-canvas-shortcuts-ignore data-canvas-no-zoom>
            <div className="space-y-4">
                <div className="rounded-lg border bg-muted/35 px-3.5 py-3">
                    <div className="flex items-center gap-2 font-medium"><Users size={17} aria-hidden />
                        {revoked ? '协作权限已撤销' : pending ? '等待房主确认加入' : role ? (role === 'host' ? '你是房主' : '已加入房间') + ' · ' + members + ' 人在线' : '与同一网络的伙伴共同编辑'}
                    </div>
                    {(role || revoked || legacy) && <p className="m-0! mt-1! text-sm leading-5 text-muted-foreground">
                        {legacy ? '此画布保留了旧版协作记录，请让房主更新后重新共享。'
                            : role && !pending && !reconnecting ? '已加入的成员可以直接同步，房主离线时也能继续创作。' : detail}
                    </p>}
                </div>
                {!revoked && <div className="space-y-1.5">
                    <label className="text-sm" htmlFor="collaboration-nickname">协作昵称</label>
                    <Space.Compact className="w-full"><Input id="collaboration-nickname" value={draftName} onChange={event => setDraftName(event.target.value)}
                        placeholder={self?.name || '默认使用 OneYes 用户名'} onPressEnter={saveName} />
                        <Button disabled={!rename || busy || draftName === (nickname || '')} onClick={saveName}>保存</Button></Space.Compact>
                </div>}
                {roster.length > 0 && <section aria-label="房间成员">
                    <h3 className="mb-2 text-sm font-medium">房间成员 <span className="ms-1 text-xs text-muted-foreground">{roster.length}</span></h3>
                    <ul className="m-0! list-none divide-y rounded-lg border p-0!">
                        {roster.map(member => {
                            const peer = peers.find(peer => peer.id === member.id), own = member.id === self?.id;
                            const canLocate = Boolean(peer && locatePeer && (peer.cursor || peer.selected.length));
                            const name = collaborationName(member, roster);
                            return <li key={member.id} data-collaboration-member-detail={member.id} className="flex min-w-0 items-center gap-2.5 px-2.5 py-2">
                                <span className="grid size-8 shrink-0 place-items-center rounded-full bg-muted font-semibold" style={{ color: memberColor(member.color) }} aria-hidden>{Array.from(member.name)[0]}</span>
                                <div className="min-w-0 flex-1">
                                    <div className="break-words text-sm font-medium">{name}{own && '（你）'}</div>
                                    <div className="text-xs text-muted-foreground">{member.role === 'host' && '房主 · '}
                                        {member.online ? peer?.action ? collaborationOperation(peer) : '在线' : '离线'}
                                    </div>
                                </div>
                                {canLocate && <Button type="text" size="small" icon={<LocateFixed size={14} />} aria-label={'定位 ' + name}
                                    onClick={() => { locatePeer?.(member.id); setOpen(false); }}>定位</Button>}
                                {role === 'host' && !own && <Button type="text" danger size="small" icon={<UserMinus size={14} />} aria-label={'移除 ' + name}
                                    onClick={() => modal.confirm({
                                        title: '移除成员「' + name + '」',
                                        content: '这台设备收到通知后会停止访问和同步该画布。已经同步到本机的内容会保留。',
                                        okText: '移除成员', cancelText: '取消', okButtonProps: { danger: true },
                                        onOk: async () => { await run(async () => { await removeMember?.(member.id); message.success('成员权限已撤销'); }); },
                                    })}>移除</Button>}
                            </li>;
                        })}
                    </ul>
                </section>}
                {invite && <div className="space-y-2 rounded-lg border p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm font-medium">邀请新成员</span>
                        <Button icon={<Copy size={15} />} onClick={() => copyText(invite, '邀请已复制')}>复制邀请</Button>
                    </div>
                    <p className="m-0! text-xs leading-5 text-muted-foreground">每份邀请限一台新设备使用。邀请下一位时，请在上一位加入后重新复制。</p>
                    {invitations && invitations.length > 1 && <Select className="w-full" aria-label="共享网络地址"
                        value={invitations.find(item => item.invite === invite)?.address} onChange={setSelectedAddress}
                        options={invitations.map(item => ({ value: item.address, label: item.address }))} />}
                </div>}
                {!role && !revoked && <Button type="primary" block disabled={!host || busy} loading={busy} onClick={() => void run(async () => {
                    await host!(); message.success('协作画布已共享');
                })}>共享当前画布</Button>}
                {(!role && !revoked || pending) && <div className="space-y-2">
                    <label className="text-sm font-medium" htmlFor="collaboration-invite">{pending ? '更换房间邀请' : '加入协作画布'}</label>
                    <Input.TextArea id="collaboration-invite" aria-label="房间邀请" value={joinInvite} onChange={event => setJoinInvite(event.target.value)}
                        placeholder="粘贴房主发来的邀请" autoSize={{ minRows: 2, maxRows: 3 }} />
                    <div className="flex gap-2">
                        <Button className="flex-1" disabled={!join || !joinInvite.trim() || busy} loading={busy} onClick={() => void run(async () => {
                            await join!(joinInvite.trim()); setJoinInvite(''); setOpen(false);
                        })}>{pending ? '使用新邀请' : '加入房间'}</Button>
                        {pending && <Button danger disabled={busy} onClick={() => void run(async () => { await cancelJoin?.(); })}>取消等待</Button>}
                    </div>
                </div>}
                {syncing && <p role="status" className="text-sm text-muted-foreground">正在同步原始素材…</p>}
                {assetsPending && !syncing && !error && <div className="flex flex-wrap items-center justify-between gap-1 rounded-lg border p-2.5 text-sm text-muted-foreground">
                    <span role="status">部分素材待同步。持有原件的成员上线后会继续取回。</span>
                    {retry && <Button size="small" type="text" icon={<RefreshCw size={14} />} onClick={retry}>重试同步</Button>}
                </div>}
                {error && <div role="alert" className="rounded-lg border px-3 py-2 text-sm" style={{ borderColor: theme.collaboration[3] }}>
                    {error}{retry && role && !pending && <Button type="link" size="small" onClick={retry}>重试同步</Button>}
                </div>}
                {!revoked && <details className="text-xs leading-5 text-muted-foreground">
                    <summary className="cursor-pointer">同步范围与连接帮助</summary>
                    <p className="mt-2">节点、连线和原始素材可共享。账号、Key、聊天、生成任务和视角保存在各自设备中。点击在线成员可以定位。</p>
                    <p className="mt-1">首次加入需要房主在线。以后打开同一画布即可继续。断线每 3 秒尝试重连。连接困难时请确认使用同一 Wi-Fi 或有线网络，并允许 Canvas 访问专用网络。</p>
                </details>}
            </div>
        </Modal>
    </>;
}
