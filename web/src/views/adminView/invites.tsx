import { useCallback, useEffect, useState } from 'react';
import { Table, Tag, Space, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { PlusOutlined, CopyOutlined, CheckOutlined } from '@ant-design/icons';
import { listInviteCodes, createInviteCode, type InviteCodeItem } from './api';
import { useLang } from '@/i18n';
import Button from '@/globalComponents/button';
import styles from './admin.module.scss';

function formatTime(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function InviteCodes() {
  const { t } = useLang();
  const [items, setItems] = useState<InviteCodeItem[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [latest, setLatest] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(
    async (p = page, ps = pageSize) => {
      setLoading(true);
      try {
        const res = await listInviteCodes({ limit: ps, offset: (p - 1) * ps });
        setItems(res.data?.items ?? []);
        setTotal(res.data?.total ?? 0);
      } catch {
        // 拦截器已 toast
      } finally {
        setLoading(false);
      }
    },
    [page, pageSize],
  );

  useEffect(() => {
    load();
  }, [load]);

  async function generate() {
    setGenerating(true);
    try {
      const res = await createInviteCode();
      if (res.data?.code) {
        setLatest(res.data.code);
        setCopied(false);
      }
      setPage(1);
      await load(1, pageSize);
    } catch {
      // 拦截器已 toast
    } finally {
      setGenerating(false);
    }
  }

  async function copyCode(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // 剪贴板不可用则忽略(用户可手动选择复制)
    }
  }

  const columns: ColumnsType<InviteCodeItem> = [
    {
      title: t('admin.invites.col.code'),
      dataIndex: 'code',
      key: 'code',
      render: (code: string) => (
        <Space>
          <span className={styles.code}>{code}</span>
          <Tooltip title={copied && latest === code ? t('admin.invites.copied') : ''}>
            <Button
              variant="ghost"
              size="sm"
              type="button"
              icon={copied && latest === code ? <CheckOutlined /> : <CopyOutlined />}
              onClick={() => copyCode(code)}
            />
          </Tooltip>
          {latest === code && <Tag color="gold">{t('admin.invites.latest')}</Tag>}
        </Space>
      ),
    },
    {
      title: t('admin.invites.col.status'),
      dataIndex: 'status',
      key: 'status',
      width: 110,
      render: (status: string) =>
        status === 'active' ? (
          <Tag color="green">{t('admin.invites.status.active')}</Tag>
        ) : (
          <Tag>{t('admin.invites.status.used')}</Tag>
        ),
    },
    {
      title: t('admin.invites.col.createdAt'),
      dataIndex: 'createdAt',
      key: 'createdAt',
      width: 190,
      render: (v: string) => formatTime(v),
    },
    {
      title: t('admin.invites.col.usedBy'),
      dataIndex: 'usedBy',
      key: 'usedBy',
      width: 110,
      render: (v: number | null) => (v ? `#${v}` : '—'),
    },
    {
      title: t('admin.invites.col.usedAt'),
      dataIndex: 'usedAt',
      key: 'usedAt',
      width: 190,
      render: (v: string | null) => formatTime(v),
    },
  ];

  return (
    <div className={styles.page}>
      <header className={styles.pageHead}>
        <h2 className={styles.pageTitle}>{t('admin.invites.title')}</h2>
        <Button
          variant="primary"
          size="md"
          icon={<PlusOutlined />}
          loading={generating}
          onClick={generate}
          type="button"
        >
          {t('admin.invites.generate')}
        </Button>
      </header>
      <Table<InviteCodeItem>
        className={styles.table}
        rowKey="id"
        columns={columns}
        dataSource={items}
        loading={loading}
        locale={{ emptyText: t('admin.invites.empty') }}
        pagination={{
          current: page,
          pageSize,
          total,
          showSizeChanger: true,
          showTotal: (n) => `${n}`,
          onChange: (p, ps) => {
            setPage(p);
            setPageSize(ps);
          },
        }}
      />
    </div>
  );
}

export default InviteCodes;
