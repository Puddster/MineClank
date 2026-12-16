import { Ban, LoaderCircle, Play, Square } from 'lucide-react'

function StartButton({ bot, isPending, sendAction }) {
  if (bot.adminState?.state === 'blocked') {
    return (
      <button className="start-button" type="button" disabled title="An administrator blocked this bot">
        <Ban size={15} /> Blocked by admin
      </button>
    )
  }
  const pending = isPending('bot:start')
  return (
    <button className="start-button" type="button" disabled={pending} onClick={() => sendAction('bot:start')}>
      {pending ? <LoaderCircle size={15} className="spin" /> : <Play size={15} fill="currentColor" />}
      Start bot
    </button>
  )
}

function LifecycleButton({ bot, isPending, sendAction }) {
  if (bot.status === 'online') {
    return (
      <button className="icon-button stop-button" type="button" title="Stop bot" aria-label="Stop bot" disabled={isPending('bot:stop')} onClick={() => sendAction('bot:stop')}>
        <Square size={15} fill="currentColor" />
      </button>
    )
  }
  if (bot.status === 'connecting' || bot.status === 'reconnecting') {
    return (
      <button className="inventory-action-button inventory-drop-stack-button stop-reconnecting-button" type="button" disabled={isPending('bot:stop')} onClick={() => sendAction('bot:stop')}>
        <Square size={14} fill="currentColor" /> Stop reconnecting
      </button>
    )
  }
  if (bot.status === 'stopping') {
    return (
      <button className="start-button" type="button" disabled>
        <LoaderCircle size={15} className="spin" /> Stopping…
      </button>
    )
  }
  return <StartButton bot={bot} isPending={isPending} sendAction={sendAction} />
}

export default function BotLifecycleActions(props) {
  return (
    <div className="lifecycle-actions">
      <LifecycleButton {...props} />
    </div>
  )
}
