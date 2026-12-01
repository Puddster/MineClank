import { ArrowLeft, ArrowRight, Bell, BookOpen, HeartPulse, ListOrdered, MessageCircle, Package, Palette, PanelsTopLeft, Radio, Settings, Users } from 'lucide-react'
import { useState } from 'react'
import BotPlayerStats from './BotPlayerStats.jsx'
import BotSettingsView from './BotSettingsView.jsx'
import DirectMessagesView from './DirectMessagesView.jsx'
import InventoryView from './InventoryView.jsx'
import LiveStreamView from './LiveStreamView.jsx'
import OnlinePlayersView from './OnlinePlayersView.jsx'
import NotificationsView from './NotificationsView.jsx'
import SavedMessagesView from './SavedMessagesView.jsx'
import ServerMenuView from './ServerMenuView.jsx'
import { pushNotificationsAvailable } from './client.js'
import { isTabAvailable } from './tab-order.js'

function ViewTabs({ activeView, setActiveView, bot, inventoryItemCount, savedMessageCount, menuItemCount, chatColorsEnabled, setChatColorsEnabled, pushAvailable, tabOrder, tabOrderError, reorderTab, resetTabOrder }) {
  const [editing, setEditing] = useState(false)
  const definitions = [
    { id: 'status', panel: 'status-panel', icon: HeartPulse, label: 'Player Status' },
    { id: 'stream', panel: 'stream-panel', icon: Radio, label: 'Live stream' },
    { id: 'direct-messages', panel: 'direct-messages-panel', icon: MessageCircle, label: 'Direct Messages' },
    { id: 'inventory', panel: 'inventory-panel', icon: Package, label: 'Inventory', count: inventoryItemCount },
    { id: 'saved', panel: 'saved-messages-panel', icon: BookOpen, label: 'Saved Messages', count: savedMessageCount },
    { id: 'players', panel: 'online-players-panel', icon: Users, label: 'Online Players', count: bot.onlinePlayers?.length || 0 },
    { id: 'notifications', panel: 'notifications-panel', icon: Bell, label: 'Notifications' },
    { id: 'settings', panel: 'settings-panel', icon: Settings, label: 'Settings' },
    { id: 'menu', panel: 'menu-panel', icon: PanelsTopLeft, label: 'Server Menu', count: menuItemCount }
  ]
  const tabsById = new Map(definitions.map(tab => [tab.id, tab]))
  const tabs = tabOrder.map(id => tabsById.get(id))

  function moveAndKeepFocus(event, id, direction) {
    const button = event.currentTarget
    reorderTab(id, direction)
    window.requestAnimationFrame(() => {
      if (button.isConnected && (document.activeElement === document.body || document.activeElement === button)) button.focus()
    })
  }

  return (
    <>
    <div className="detail-view-header">
      <div id="bot-view-tabs" className={`detail-tabs ${editing ? 'editing' : ''}`}
        role={editing ? 'group' : 'tablist'} aria-label={editing ? 'Reorder bot views' : 'Bot views'}>
        {tabs.filter(tab => editing || isTabAvailable(tab.id, bot, pushAvailable)).map(({ id, panel, icon: Icon, label, count }) => {
          const index = tabOrder.indexOf(id)
          const available = isTabAvailable(id, bot, pushAvailable)
          return <div key={id} className={`detail-tab-group ${!available ? 'unavailable' : ''}`} role="presentation">
            {editing && <button type="button" className="tab-order-arrow"
              aria-label={`Move ${label} left, position ${index + 1} of ${tabs.length}`}
              aria-disabled={index === 0} onClick={event => moveAndKeepFocus(event, id, -1)}><ArrowLeft size={14} /></button>}
            <button
              id={`${id === 'saved' ? 'saved-messages' : id}-tab`}
              type="button"
              role={editing ? undefined : 'tab'}
              aria-selected={editing ? undefined : activeView === id}
              aria-pressed={editing ? activeView === id : undefined}
              aria-controls={panel}
              aria-label={available ? label : `${label} (unavailable)`}
              title={available ? label : `${label} (unavailable)`}
              className={`detail-tab ${activeView === id ? 'selected' : ''}`}
              disabled={!available}
              onClick={() => setActiveView(id)}
            >
              <Icon size={15} aria-hidden="true" /><span className="tab-label">{label}</span>
              {available && count !== undefined && <span className="tab-count">{count}</span>}
            </button>
            {editing && <button type="button" className="tab-order-arrow"
              aria-label={`Move ${label} right, position ${index + 1} of ${tabs.length}`}
              aria-disabled={index === tabs.length - 1} onClick={event => moveAndKeepFocus(event, id, 1)}><ArrowRight size={14} /></button>}
          </div>
        })}
      </div>
      <button type="button" className={`tab-order-edit ${editing ? 'selected' : ''}`}
        aria-label={editing ? 'Finish editing tab order' : 'Edit tab order'}
        title={editing ? 'Finish editing tab order' : 'Edit tab order'}
        aria-pressed={editing} aria-controls="bot-view-tabs"
        onClick={() => setEditing(current => !current)}><ListOrdered size={16} /></button>
      {editing && <button type="button" className="tab-order-reset" onClick={resetTabOrder}>Reset tab order</button>}
      {activeView === 'stream' && (
        <div className="stream-controls">
          <button
            type="button"
            className="color-toggle"
            title={chatColorsEnabled ? 'Disable chat colors' : 'Enable chat colors'}
            aria-label={chatColorsEnabled ? 'Disable chat colors' : 'Enable chat colors'}
            aria-pressed={chatColorsEnabled}
            onClick={() => setChatColorsEnabled(enabled => !enabled)}
          ><Palette size={14} /></button>
          <span className="stream-indicator"><span className="status-dot status-online" /> LIVE</span>
        </div>
      )}
    </div>
    {tabOrderError && <div className="error-banner" role="status">{tabOrderError}</div>}
    </>
  )
}

function ActiveView(props) {
  const { activeView, bot, openWindow } = props
  if (activeView === 'status') {
    return <section className="status-view detail-view" id="status-panel" role="tabpanel" aria-labelledby="status-tab"><BotPlayerStats bot={bot} pinBoard={props.pinBoard} /></section>
  }
  if (activeView === 'stream') {
    return <LiveStreamView bot={bot} chatColorsEnabled={props.chatColorsEnabled} onCommand={props.onCommand} onPlayer={props.onPlayer} />
  }
  if (activeView === 'direct-messages') {
    return <DirectMessagesView key={bot.id} bot={bot} connection={props.connection} isPending={props.isPending} sendAction={props.sendAction} notice={props.notice} />
  }
  if (activeView === 'settings') {
    return <BotSettingsView selectedBot={bot} isPending={props.isPending} openEditBotProfile={props.openEditBotProfile} onDelete={props.onDeleteBot} onReauthenticate={props.onReauthenticate} sendAction={props.sendAction} />
  }
  if (activeView === 'notifications') {
    return <NotificationsView key={bot.id} bot={bot} settings={props.notificationSettings[bot.id]} publicKey={props.pushPublicKey} connection={props.connection} sendAction={props.sendNotificationAction} />
  }
  if (activeView === 'inventory') {
    return <InventoryView
      key={JSON.stringify([bot.id, bot.status, props.connection, openWindow?.id, props.inventorySlots])}
      selectedBot={bot}
      inventorySlots={props.inventorySlots}
      inventoryItemCount={props.inventoryItemCount}
      selectedInventorySlot={props.selectedInventorySlot}
      selectedInventoryItem={props.selectedInventoryItem}
      inventoryActionsOpen={props.inventoryActionsOpen}
      setInventoryActionsOpen={props.setInventoryActionsOpen}
      setSelectedInventorySlot={props.setSelectedInventorySlot}
      setConfirmDropSlot={props.setConfirmDropSlot}
      confirmDropSlot={props.confirmDropSlot}
      connection={props.connection}
      isPending={props.isPending}
      sendAction={props.sendAction}
      pinBoard={props.pinBoard}
    />
  }
  if (activeView === 'saved') {
    return <SavedMessagesView
      categories={props.savedMessageCategories}
      entries={props.savedMessages}
      filteredEntries={props.filteredSavedMessages}
      search={props.savedMessageSearch}
      category={props.savedMessageCategory}
      onSearchChange={props.setSavedMessageSearch}
      onCategoryChange={props.setSavedMessageCategory}
      onAdd={props.onAddSavedMessage}
      onChoose={props.onChooseSavedMessage}
      onEdit={props.onEditSavedMessage}
      onDelete={props.onDeleteSavedMessage}
      pinBoard={props.pinBoard}
    />
  }
  if (activeView === 'players') {
    return <OnlinePlayersView bot={bot} onlinePlayers={bot.onlinePlayers || []} nearbyPlayers={props.nearbyPlayers} allPlayers={props.allOnlinePlayers} onMessage={props.onPlayer} />
  }
  return openWindow
    ? <ServerMenuView key={`${bot.id}:${openWindow.id}`} openWindow={openWindow} selectedBot={bot} menuItemCount={props.menuItemCount} isPending={props.isPending} sendAction={props.sendAction} />
    : <div className="inventory-empty">No server menu is open.</div>
}

export default function BotViews(props) {
  const pushAvailable = pushNotificationsAvailable()
  const activeView = !pushAvailable && props.activeView === 'notifications' ? 'status' : props.activeView
  return (
    <>
      <ViewTabs
        activeView={activeView}
        setActiveView={props.setActiveView}
        bot={props.bot}
        inventoryItemCount={props.inventoryItemCount}
        savedMessageCount={props.savedMessages.length}
        menuItemCount={props.menuItemCount}
        chatColorsEnabled={props.chatColorsEnabled}
        setChatColorsEnabled={props.setChatColorsEnabled}
        pushAvailable={pushAvailable}
        tabOrder={props.tabOrder}
        tabOrderError={props.tabOrderError}
        reorderTab={props.reorderTab}
        resetTabOrder={props.resetTabOrder}
      />
      <ActiveView {...props} activeView={activeView} />
    </>
  )
}