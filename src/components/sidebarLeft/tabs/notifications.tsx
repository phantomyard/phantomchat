import {i18n} from '@lib/langPack';
import {useAppSettings} from '@stores/appSettings';
import CheckboxFieldTsx from '@components/checkboxFieldTsx';
import Row from '@components/rowTsx';
import Section from '@components/section';
import {createMemo, createSignal} from 'solid-js';
import {toastNew} from '@components/toast';
import Button from '@components/buttonTsx';
import cancelEvent from '@helpers/dom/cancelEvent';
import {useHotReloadGuard} from '@lib/solidjs/hotReloadGuard';
import PhantomChatBackgroundNotifications from '@components/sidebarLeft/tabs/phantomchatBackgroundNotifications';
import App from '@config/app';

const NotificationsSection = () => {
  const {uiNotificationsManager} = useHotReloadGuard();
  const [appSettings, setAppSettings] = useAppSettings();
  const [permission, setPermission] = createSignal<NotificationPermission>(Notification.permission);
  const isGranted = createMemo(() => permission() === 'granted');

  const onClick = (e: MouseEvent) => {
    cancelEvent(e);
    // const now = Date.now();
    Notification.requestPermission().then((permission) => {
      setPermission(permission);
      if(permission === 'granted') {
        uiNotificationsManager.onPushConditionsChange();
      } else {
        throw 1;
      }
    }, () => {
      // if((Date.now() - now) < 100) {
      toastNew({langPackKey: 'Notifications.Restricted'});
      // }
    });
  };

  const NotificationRow = (props: Parameters<typeof Row>[0]) => {
    return (
      <Row
        {...props}
        fakeDisabled={!isGranted()}
        clickable={!isGranted() && onClick}
      />
    );
  };

  const NotificationCheckbox = (props: Parameters<typeof CheckboxFieldTsx>[0]) => {
    return (
      <CheckboxFieldTsx
        {...props}
        checked={isGranted() && props.checked}
      />
    );
  };

  return (
    <Section
      name="Notifications.Web"
      caption={isGranted() ? 'MultiAccount.ShowNotificationsFromCaption' : 'Notifications.Default'}
    >
      <NotificationRow>
        <Row.CheckboxFieldToggle>
          <NotificationCheckbox
            checked={appSettings.notifications.desktop}
            onChange={(value) => setAppSettings('notifications', 'desktop', value)}
            toggle
          />
        </Row.CheckboxFieldToggle>
        <Row.Title>{i18n('Notifications.Show')}</Row.Title>
      </NotificationRow>
      {App.pushEnabled && (
        <NotificationRow>
          <Row.CheckboxFieldToggle>
            <NotificationCheckbox
              checked={appSettings.notifications.push}
              onChange={(value) => setAppSettings('notifications', 'push', value)}
              toggle
            />
          </Row.CheckboxFieldToggle>
          <Row.Title>{i18n('Notifications.Offline')}</Row.Title>
        </NotificationRow>
      )}
      <NotificationRow>
        <Row.CheckboxFieldToggle>
          <NotificationCheckbox
            checked={appSettings.notifyAllAccounts}
            onChange={(value) => setAppSettings('notifyAllAccounts', value)}
            toggle
          />
        </Row.CheckboxFieldToggle>
        <Row.Title>{i18n('MultiAccount.AllAccounts')}</Row.Title>
      </NotificationRow>
      {!isGranted() && (
        <Button
          text="Notifications.Enable"
          class="btn-primary primary btn-transparent"
          icon="unmute"
          disabled={isGranted()}
          onClick={onClick}
        />
      )}
    </Section>
  );
};

const Notifications = () => {
  return (
    <>
      <NotificationsSection />
      {App.pushEnabled && <PhantomChatBackgroundNotifications />}
    </>
  );
}

export default Notifications;
