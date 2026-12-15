// 用户详情页：聊天/群聊头像点击进入。按好友关系展示资料与操作。
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useLang } from '@/i18n';
import UserDetailPanel, { type UserDetailSeed } from '@/globalComponents/userDetail';
import styles from './style.module.scss';

function UserDetailView() {
  const { userId: rawUserId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useLang();

  const targetId = Number(rawUserId);
  const validId = Number.isInteger(targetId) && targetId > 0;
  const rawState = location.state as UserDetailSeed | null;
  const seed = rawState && typeof rawState === 'object' ? rawState : undefined;

  const goBack = () => {
    if (seed?.fromConversationId || seed?.fromPath) {
      navigate(-1);
    } else {
      navigate('/chat');
    }
  };

  return (
    <div className={styles.page} data-testid="user-detail-page">
      <header className={styles.header}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={goBack}
          aria-label={t('userDetail.back')}
          data-testid="user-detail-back-btn"
        >
          <span className={styles.backArrow} />
        </button>
        <span className={styles.headerTitle}>{t('userDetail.title')}</span>
        <span className={styles.headerSpacer} />
      </header>
      <div className={styles.body}>
        {validId ? (
          <UserDetailPanel key={targetId} userId={targetId} seed={seed} variant="page" />
        ) : (
          <div className={styles.invalid}>{t('userDetail.invalidUser')}</div>
        )}
      </div>
    </div>
  );
}

export default UserDetailView;
