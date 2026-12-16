import { useEffect, useState, type FormEvent } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router-dom';
import { useDispatch } from 'react-redux';
import { login } from '@/store/userStore';
import { ConfigProvider, Spin, theme as antdTheme } from 'antd';
import {
  UserOutlined,
  LockOutlined,
  LoginOutlined,
  LogoutOutlined,
  GiftOutlined,
  FundOutlined,
  SafetyCertificateOutlined,
  ExperimentOutlined,
} from '@ant-design/icons';
import { adminMe, adminLogin, adminLogout, type AdminProfile } from './api';
import { useLang } from '@/i18n';
import { useToast } from '@/globalComponents/toast';
import TextInput from '@/globalComponents/textInput';
import PasswordInput from '@/globalComponents/passwordInput';
import Button from '@/globalComponents/button';
import styles from './admin.module.scss';

type SessionState = 'loading' | 'out' | 'in';


function syncAdminUser(dispatch: ReturnType<typeof useDispatch>, profile: AdminProfile) {
  dispatch(login({
    id: profile.id,
    username: profile.username,
    nickname: profile.nickname ?? '',
    email: profile.email ?? '',
    avatar: profile.avatar ?? '',
    bio: '',
    phone: '',
    status: profile.status,
    gender: '',
    createdAt: '',
    updatedAt: '',
    lastSeen: '',
  }));
}

function AdminLogin({ onSuccess }: { onSuccess: () => void }) {
  const dispatch = useDispatch();
  const toast = useToast();
  const { t } = useLang();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);

  async function onSubmit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    if (!username || !password) {
      toast.err(t('admin.login.empty'));
      return;
    }
    setLoading(true);
    try {
      const res = await adminLogin(username, password);
      if (!res.data?.isAdmin) throw new Error('not admin');
      syncAdminUser(dispatch, res.data);
      toast.ok(t('admin.login.ok'));
      onSuccess();
    } catch {
      toast.err(t('admin.login.fail'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className={`${styles.shell} theme-dark`}>
      <div className={styles.loginCard}>
        <div className={styles.loginHead}>
          <SafetyCertificateOutlined className={styles.loginIcon} />
          <h1 className={styles.loginTitle}>{t('admin.login.title')}</h1>
          <p className={styles.loginSub}>{t('admin.login.sub')}</p>
        </div>
        <form noValidate onSubmit={onSubmit} className={styles.loginForm}>
          <TextInput
            label={t('auth.fields.username')}
            prefix={<UserOutlined />}
            autoComplete="username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
          />
          <PasswordInput
            label={t('auth.fields.password')}
            prefix={<LockOutlined />}
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
          <Button
            type="submit"
            variant="primary"
            size="lg"
            block
            loading={loading}
            icon={<LoginOutlined />}
          >
            {t('admin.login.submit')}
          </Button>
        </form>
      </div>
    </div>
  );
}

function AdminView() {
  const dispatch = useDispatch();
  const { t } = useLang();
  const location = useLocation();
  const [state, setState] = useState<SessionState>('loading');
  const [profile, setProfile] = useState<AdminProfile | null>(null);

  useEffect(() => {
    let alive = true;
    adminMe().then((profile) => {
      if (!alive) return;
      setProfile(profile);
      if (profile) syncAdminUser(dispatch, profile);
      setState(profile ? 'in' : 'out');
    });
    return () => {
      alive = false;
    };
  }, []);

  async function logout() {
    try {
      await adminLogout();
    } catch {
      // 忽略:清 cookie 失败也直接回登录态
    }
    setState('out');
    setProfile(null);
  }

  if (state === 'loading') {
    return (
      <div className={`${styles.shell} theme-dark ${styles.center}`}>
        <Spin size="large" />
      </div>
    );
  }

  if (state === 'out') {
    return <AdminLogin onSuccess={() => setState('in')} />;
  }

  const section = location.pathname.startsWith('/admin/tokens')
    ? 'tokens'
    : location.pathname.startsWith('/admin/evals')
      ? 'evals'
      : 'invites';

  return (
    <ConfigProvider
      theme={{
        algorithm: antdTheme.darkAlgorithm,
        token: {
          colorPrimary: '#6366f1',
          colorBgContainer: '#131316',
          colorBgElevated: '#1c1c20',
          colorBorderSecondary: 'rgba(255, 255, 255, 0.08)',
        },
      }}
    >
      <div className={`${styles.shell} theme-dark`}>
        <aside className={styles.sidebar}>
          <div className={styles.brand}>
            <SafetyCertificateOutlined />
            <span>{t('admin.title')}</span>
          </div>
          <nav className={styles.nav}>
            <NavLink
              to="/admin/invites"
              className={`${styles.navItem} ${section === 'invites' ? styles.navActive : ''}`}
            >
              <GiftOutlined />
              <span>{t('admin.nav.invites')}</span>
            </NavLink>
            <NavLink
              to="/admin/tokens"
              className={`${styles.navItem} ${section === 'tokens' ? styles.navActive : ''}`}
            >
              <FundOutlined />
              <span>{t('admin.nav.tokens')}</span>
            </NavLink>
            <NavLink
              to="/admin/evals"
              className={`${styles.navItem} ${section === 'evals' ? styles.navActive : ''}`}
            >
              <ExperimentOutlined />
              <span>{t('admin.nav.eval')}</span>
            </NavLink>
          </nav>
          <div className={styles.sidebarFoot}>
            <div className={styles.adminBadge}>
              <span className={styles.adminDot} />
              {profile?.username ?? t('admin.nav.user')}
            </div>
            <Button variant="ghost" size="sm" icon={<LogoutOutlined />} onClick={logout} type="button">
              {t('admin.nav.logout')}
            </Button>
          </div>
        </aside>
        <main className={styles.content}>
          <Outlet />
        </main>
      </div>
    </ConfigProvider>
  );
}

export default AdminView;
