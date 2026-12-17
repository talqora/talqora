import { useDispatch, useSelector } from 'react-redux';
import axios from 'axios';
import layoutStyle from './style.module.scss';
import { Outlet, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useState, useRef, useEffect } from 'react';
import SettingView from '@/views/settingView';
import type { RootState } from '@/store/rootStore';
import useGlobalMessageListener from '@/hooks/useGlobalMessageListener';
import useAppResync from '@/hooks/useAppResync';
import { useLogout } from '@/hooks/useLogout';
import CallModal from '@/globalComponents/callModal';
import ConferenceModal from '@/globalComponents/conferenceModal';
import { API_BASE_URL, buildServerUrl } from '@/utils/runtime';
import { login } from '@/store/userStore';
import { defaultAvatar } from '@/assets/images';
import { useLang } from '@/i18n';
import PopoverMenu from '@/globalComponents/popoverMenu';

function Layout() {
    const user = useSelector((state: RootState) => state.user);
    const { t } = useLang();
    const dispatch = useDispatch();
    const handleLogout = useLogout();
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const [sessionReady, setSessionReady] = useState(false);
    // 进入具体会话(/chat/:id)或用户详情页(/profile/:id)时,移动端隐藏底部 Tab 栏,全屏展示
    const inChatDetail = /^\/(chat\/.+|profile\/.+)/.test(pathname);
    // 用当前 cookie 会话刷新一次用户信息，避免切换账号(如管理后台登录)后沿用本地持久化的旧 userId 调接口导致 403
    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const csrf = decodeURIComponent((document.cookie.match(/(?:^|; )csrfToken=([^;]*)/) || [])[1] || '');
                const res = await axios.post(`${API_BASE_URL}/api/refresh`, {}, {
                    withCredentials: true,
                    timeout: 10000,
                    headers: csrf ? { 'X-CSRF-Token': csrf } : {},
                });
                const u = res.data?.data?.user;
                if (alive && u && u.id) {
                    dispatch(login({
                        id: u.id, username: u.username || '', nickname: u.nickname || '',
                        email: u.email || '', avatar: u.avatar || '', bio: u.bio || '',
                        phone: u.phone || '', status: u.status || '', gender: u.gender || '',
                        createdAt: u.createdAt || '', updatedAt: u.updatedAt || '', lastSeen: u.lastSeen || '',
                    }));
                }
            } catch {
                // 会话失效时交给后续接口的 401 拦截统一跳登录
            } finally {
                if (alive) setSessionReady(true);
            }
        })();
        return () => { alive = false; };
    }, [dispatch]);
    useGlobalMessageListener(sessionReady); // 全局消息监听(等会话身份同步后再拉基线)
    useAppResync(); // 回前台重同步:后台挂起后消息/来电的恢复(探测→重连+Resume→resync)
    // 导航栏选项列表(桌面竖栏 / 移动底栏共用)
    const itemList = [
        {
            name: 'chat',
            icon: 'icon-message-fill',
            path: '/chat'
        },
        {
            name: 'directory',
            icon: 'icon-contacts-fill',
            path: '/directory'
        },
        {
            name: 'agent',
            icon: 'icon-robot-fill',
            path: '/agent'
        },
        {
            name: 'knowledge',
            icon: 'icon-book-fill',
            path: '/knowledge'
        },
        // [2026-12-13 下线] 互动小游戏入口隐藏；恢复时取消注释即可（路由见 router/index.tsx）。
        // {
        //     name: 'game',
        //     icon: 'icon-play-circle-fill',
        //     path: '/game'
        // },
        {
            // 「我」仅移动端底栏显示;桌面侧栏用头像/☰ 提供同等功能
            name: 'me',
            icon: 'icon-user',
            path: '/me',
            mobileOnly: true,
        }
    ]

    // 菜单栏
    const [menuVisible, setMenuVisible] = useState(false);
    const menuRef = useRef<HTMLDivElement>(null);
    // 设置中心
    const [settingVisible, setSettingVisible] = useState(false);
    // 点击外部关闭
    useEffect(() => {
        if (!menuVisible) return;

        const handleClickOutside = (event: MouseEvent) => {
            if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuVisible(false);
        };

        document.addEventListener('mousedown', handleClickOutside);
        return () => {
            document.removeEventListener('mousedown', handleClickOutside);
        };
    }, [menuVisible]);

    // 关闭设置中心(给子组件)
    const handleCloseSetting = () => {
        setSettingVisible(false);
    }
    // 点击设置中心
    const handleSetting = () => {
        setSettingVisible(!settingVisible);
        setMenuVisible(false); // 微信点「设置」后菜单收起,不留在背后
    };    
    // 点击菜单栏
    const handleMenu = () => {
        setMenuVisible(!menuVisible);
    };
    // 点击头像 → 进入本人详情页
    const handleProfile = () => {
        setMenuVisible(false);
        navigate(`/profile/${user.id}`, {
            state: {
                userId: user.id,
                username: user.username,
                nickname: user.nickname || null,
                avatar: user.avatar || null,
                gender: user.gender || null,
                bio: user.bio || null,
                type: 'user',
                fromPath: pathname,
            },
        });
    };
    // 菜单选项
    const menuItems = [
        {
            key: 'setting',
            label: t('layout.menu.setting'),
            onClick: handleSetting,
        },
        {
            key: 'logout',
            label: t('layout.menu.logout'),
            onClick: handleLogout,
        },
    ];


    return (
        <div className={`${layoutStyle.layout_container} ${inChatDetail ? layoutStyle.no_tabbar : ''}`}>
            {/* 左导航栏 */}
            <div className={layoutStyle.left_nav}>
                {/* 头像 */}
                <div className={layoutStyle.left_nav_item_avatar} onClick={handleProfile}>
                        <img src={user.avatar ? buildServerUrl(user.avatar) : defaultAvatar} alt="" />
                </div>
                {/* 选项 */}
                {
                    itemList.map(item => {
                        return (
                            <NavLink
                                key={item.name}
                                to={item.path}
                                data-testid={`nav-${item.name}`}
                                className={({isActive}) =>
                                    `${layoutStyle.left_nav_item} ${item.mobileOnly ? layoutStyle.mobile_only : ''} ${isActive ? layoutStyle.active : ''}`
                                }
                            >
                                <i className={`iconfont ${layoutStyle.my_iconfont} ${item.icon}`}></i>
                                <span className={layoutStyle.tab_label}>{t(`layout.tab.${item.name}`)}</span>
                            </NavLink>
                        )
                    })
                }
                {/* 设置中心 */}
                <div className={layoutStyle.left_nav_item_menu} onClick={handleMenu}>
                    <i className={`iconfont ${layoutStyle.my_iconfont} icon-menu`}></i>
                </div>
                {/* 菜单栏 */}
                {menuVisible && (
                    <div className={layoutStyle.menu_anchor} ref={menuRef}>
                        <PopoverMenu items={menuItems} />
                    </div>
                )}
            </div>


            {/* 二级路由出口 */}
            <Outlet/>
            {/* 设置中心弹窗 */}
            {settingVisible && (
                <SettingView onClose={handleCloseSetting}/>
            )}
            
            {/* 语音通话弹窗 */}
            <CallModal />
            {/* 群聊多人会议弹窗(常驻:负责接收邀请与会议舞台) */}
            <ConferenceModal />
        </div>
    )
}

export default Layout;