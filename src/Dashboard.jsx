import { useRef, useState } from 'react'
import { createRequestId, pushNotificationsAvailable } from './client.js'
import { availableTabOrFirst, DEFAULT_TAB_ORDER, firstAvailableTab, moveTab, readTabOrder, saveTabOrder } from './tab-order.js'
import DashboardShell from './DashboardShell.jsx'
import { useBotProfileController } from './useBotProfileController.js'
import { useCommandDraft } from './useCommandDraft.js'
import { useCommandController } from './useCommandController.js'
import { useSavedMessageController } from './useSavedMessageController.js'
import { formatOnlinePlayerDisplayName } from './online-player-display-name.js'
import { useDashboardSocket } from './useDashboardSocket.js'
import './Dashboard.css'

function Dashboard({ user, canSignOut, theme, onConnectionLost }) {
  const { activeTheme, toggleTheme } = theme
  const [bots, setBots] = useState([])
  const [selectedId, setSelectedId] = useState(null)
  const [pending, setPending] = useState({})
  const [notice, setNotice] = useState('')
  const [chatColorsEnabled, setChatColorsEnabled] = useState(true)
  const [activeView, setActiveView] = useState(null)
  const [tabPreference, setTabPreference] = useState(readTabOrder)
  const [pinBoards, setPinBoards] = useState({})
  const [notificationSettings, setNotificationSettings] = useState({})
  const [pushPublicKey, setPushPublicKey] = useState('')
  const [pinEditBotId, setPinEditBotId] = useState(null)
  const [pinNotice, setPinNotice] = useState('')
  const [selectedInventorySlot, setSelectedInventorySlot] = useState(null)
  const [inventoryActionsOpen, setInventoryActionsOpen] = useState(false)
  const [dropConfirmation, setDropConfirmation] = useState(null)
  const pendingRef = useRef({})
  const pendingCallbacksRef = useRef({})
  const openWindowsRef = useRef({})
  const commandDraft = useCommandDraft()
  const { command, setCommand, suggestions, setSuggestions, commandHistoryRef, historyNavigationRef,
    completionRequestRef, commandInputRef } = commandDraft
  const savedMessageController = useSavedMessageController({
    sendAction,
    setCommand,
    historyNavigationRef,
    commandInputRef
  })
  const {
    savedMessages,
    setSavedMessages,
    savedMessageSearch,
    setSavedMessageSearch,
    savedMessageCategory,
    setSavedMessageCategory,
    savedMessageDraft,
    setSavedMessageDraft,
    savedMessageToDelete,
    setSavedMessageToDelete,
    savedMessageToFill,
    setSavedMessageToFill,
    savedMessageValues,
    setSavedMessageValues,
    savedMessageFillError,
    savedMessageCategories,
    filteredSavedMessages,
    fillSavedMessage,
    chooseSavedMessage,
    saveSavedMessage,
    confirmDeleteSavedMessage
  } = savedMessageController

  const selectedBot = bots.find(bot => bot.id === selectedId) || bots[0] || null
  const profileController = useBotProfileController({ selectedBot, sendAction, setNotice })
  const { connection, socketRef } = useDashboardSocket({
    setBots,
    setSelectedId,
    setActiveView,
    selectedBotId: selectedBot?.id,
    setInitialView: bot => setActiveView(current => current ?? firstAvailableTab(tabPreference.order, bot, pushNotificationsAvailable())),
    setSavedMessages,
    setPinBoards,
    setNotificationSettings,
    setPushPublicKey,
    setPinNotice,
    setSuggestions,
    setInventoryActionsOpen,
    setConfirmDropSlot,
    setPending,
    setNotice,
    setBotProfileError: profileController.setBotProfileError,
    setSavedMessageDraft,
    setSavedMessageToDelete,
    setBotProfileDraft: profileController.setBotProfileDraft,
    setBotProfileToDelete: profileController.setBotProfileToDelete,
    setBotToReauthenticate: profileController.setBotToReauthenticate,
    pendingRef,
    pendingCallbacksRef,
    completionRequestRef,
    openWindowsRef,
    onConnectionLost,
    resetPendingState: () => {
      Object.values(pendingCallbacksRef.current).forEach(({ reject }) => reject(new Error('Control service is offline')))
      pendingCallbacksRef.current = {}
      pendingRef.current = {}
      completionRequestRef.current = null
    }
  })

  const authenticationPrompt = bots.find(bot => bot.authentication?.status === 'required')
  const onlinePlayers = selectedBot?.onlinePlayers || []
  const nearbyPlayers = onlinePlayers
    .filter(player => !player.isSelf && Number.isFinite(player.distance))
    .slice()
    .sort((left, right) => left.distance - right.distance || left.username.localeCompare(right.username))
  const allOnlinePlayers = onlinePlayers
    .slice()
    .sort((left, right) => (
      formatOnlinePlayerDisplayName(left.displayName).localeCompare(formatOnlinePlayerDisplayName(right.displayName)) ||
      left.username.localeCompare(right.username)
    ))
  const onlineCount = bots.filter(bot => bot.status === 'online').length
  const inventorySlots = selectedBot?.inventory || []
  const inventoryItemCount = inventorySlots.filter(Boolean).length
  const openWindow = selectedBot?.openWindow || null
  const menuItemCount = openWindow?.slots
    ?.slice(0, openWindow.inventoryStart)
    .filter(Boolean).length || 0
  const selectedInventoryItem = selectedInventorySlot === null ? null : inventorySlots[selectedInventorySlot]
  const validDropConfirmation = dropConfirmation?.id === selectedBot?.id && activeView === 'inventory' &&
    selectedBot?.status === 'online' && connection === 'online' && !openWindow &&
    dropConfirmation.item === JSON.stringify(inventorySlots[dropConfirmation.slot])
  const confirmDropSlot = validDropConfirmation ? dropConfirmation.slot : null
  const isPending = action => Object.values(pending).includes(action)
  const pins = pinBoards[selectedBot?.id] || []
  const pinBoard = {
    pins,
    notice: pinNotice,
    editing: Boolean(selectedBot && pinEditBotId === selectedBot.id),
    disabled: connection !== 'online' || isPending('pin-board:set') || isPending('pin-board:move'),
    inventoryDisabled: connection !== 'online' || Boolean(openWindow) || ['bot:inventory-move', 'bot:inventory-click', 'bot:inventory-drop-one', 'bot:inventory-drop-stack'].some(isPending),
    has: (type, ref) => pins.some(pin => pin.type === type && pin.ref === ref),
    toggle: (type, ref) => sendAction('pin-board:set', {
      pin: { type, ref }, enabled: !pins.some(pin => pin.type === type && pin.ref === ref)
    }),
    move: (source, target, after) => sendAction('pin-board:move', { source, target, after }),
    setEditing: enabled => {
      setPinNotice('')
      setPinEditBotId(enabled ? selectedBot?.id : null)
      setInventoryActionsOpen(false)
      setDropConfirmation(null)
    }
  }

  if (dropConfirmation && !validDropConfirmation) setDropConfirmation(null)
  if (pinEditBotId && pinEditBotId !== selectedBot?.id) setPinEditBotId(null)

  function setConfirmDropSlot(slot) {
    setDropConfirmation(slot === null ? null : { id: selectedBot.id, slot, item: JSON.stringify(inventorySlots[slot]) })
  }

  function reorderTab(id, direction) {
    const order = moveTab(tabPreference.order, id, direction)
    if (order === tabPreference.order) return
    setTabPreference(saveTabOrder(order))
  }

  function sendAction(type, values = {}) {
    if (socketRef.current?.readyState !== WebSocket.OPEN) {
      setNotice('Control service is offline')
      return false
    }
    const requestId = createRequestId()
    pendingRef.current[requestId] = type
    setPending({ ...pendingRef.current })
    socketRef.current.send(JSON.stringify({ type, id: selectedBot?.id, requestId, ...values }))
    if (type === 'bot:command' && selectedBot?.id && typeof values.command === 'string') {
      const history = commandHistoryRef.current[selectedBot.id] || []
      commandHistoryRef.current[selectedBot.id] = [...history, values.command].slice(-100)
      historyNavigationRef.current = null
    }
    return true
  }

  function sendNotificationAction(type, values = {}) {
    if (socketRef.current?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Control service is offline'))
    return new Promise((resolve, reject) => {
      const requestId = createRequestId()
      pendingCallbacksRef.current[requestId] = { resolve, reject }
      pendingRef.current[requestId] = type
      setPending({ ...pendingRef.current })
      socketRef.current.send(JSON.stringify({ type, id: selectedBot?.id, requestId, ...values }))
    })
  }

  const commandController = useCommandController({
    draft: commandDraft,
    selectedBot,
    connection,
    socketRef,
    sendAction
  })

  return <DashboardShell
    bots={bots}
    onlineCount={onlineCount}
    selectedBot={selectedBot}
    user={user}
    canSignOut={canSignOut}
    activeTheme={activeTheme}
    toggleTheme={toggleTheme}
    connection={connection}
    profileController={profileController}
    authenticationPrompt={authenticationPrompt}
    panelProps={{
      isPending, sendAction, connection, activeView, setActiveView, openWindow, menuItemCount,
      tabOrder: tabPreference.order, tabOrderError: tabPreference.error, reorderTab,
      resetTabOrder: () => setTabPreference(saveTabOrder([...DEFAULT_TAB_ORDER])),
      notificationSettings, pushPublicKey, sendNotificationAction,
      pinBoard,
      inventoryItemCount, savedMessages, inventorySlots, selectedInventorySlot,
      selectedInventoryItem, inventoryActionsOpen, confirmDropSlot, setInventoryActionsOpen,
      setSelectedInventorySlot, setConfirmDropSlot,
      chatColorsEnabled, setChatColorsEnabled,
      command, suggestions, commandInputRef, commandController,
      savedMessageCategories, filteredSavedMessages, savedMessageSearch,
      setSavedMessageSearch, savedMessageCategory, setSavedMessageCategory,
      onAddSavedMessage: () => setSavedMessageDraft({ id: null, title: '', category: '', message: '' }),
      onChooseSavedMessage: chooseSavedMessage,
      onActivatePin: pin => {
        if (pin.type === 'inventory') {
          setSelectedInventorySlot(Number(pin.ref))
          setInventoryActionsOpen(false)
          setActiveView('inventory')
        } else if (pin.type === 'message') {
          const entry = savedMessages.find(message => message.id === pin.ref)
          if (!entry) return
          if (activeView === 'direct-messages') setActiveView('saved')
          chooseSavedMessage(entry)
          if (activeView === 'direct-messages' && !/\{\{[A-Za-z][A-Za-z0-9_]*\}\}/.test(entry.message)) {
            window.requestAnimationFrame(() => commandInputRef.current?.focus())
          }
        }
      },
      onEditSavedMessage: setSavedMessageDraft,
      onDeleteSavedMessage: setSavedMessageToDelete,
      nearbyPlayers, allOnlinePlayers,
      onPlayer: username => {
        setActiveView('stream')
        commandController.fillWhisperCommand(username)
      },
      onCommand: commandController.fillCommand,
      openEditBotProfile: profileController.openEditBotProfile,
      onDeleteBot: profileController.setBotProfileToDelete,
      onReauthenticate: profileController.setBotToReauthenticate,
      notice
    }}
    savedDialogProps={{
      draft: savedMessageDraft, setDraft: setSavedMessageDraft,
      onSave: saveSavedMessage, toFill: savedMessageToFill,
      values: savedMessageValues, setValues: setSavedMessageValues,
      fillError: savedMessageFillError,
      onFill: () => fillSavedMessage(savedMessageToFill, savedMessageValues),
      onCancelFill: () => setSavedMessageToFill(null),
      toDelete: savedMessageToDelete,
      onCancelDelete: () => setSavedMessageToDelete(null),
      onConfirmDelete: confirmDeleteSavedMessage, isPending
    }}
    onSelectBot={bot => {
      setPinEditBotId(null)
      setSelectedId(bot.id)
      setActiveView(current => availableTabOrFirst(current, tabPreference.order, bot, pushNotificationsAvailable()))
      setSelectedInventorySlot(null)
      setInventoryActionsOpen(false)
      setConfirmDropSlot(null)
    }}
    onConfirmDrop={slot => {
      if (sendAction('bot:inventory-drop-stack', { slot })) {
        setConfirmDropSlot(null)
        setSelectedInventorySlot(null)
      }
    }}
    onCancelDrop={() => setConfirmDropSlot(null)}
  />
}

export default Dashboard