// 分层摘要树（summary-tree）：树状架构图（父节点在上、子节点横排、连接线相连、按层配色）。
// 数据来自 GET /agents/{id}/summary-trees（列表接口取群元数据；选定群后取嵌套树）。

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useLang } from '@/i18n';
import Select from '@/globalComponents/select';
import { getAgentSummaryTrees } from './api';
import type {
  AgentSummaryTreeGroup,
  AgentSummaryTreeNode,
  AgentSummaryTrees,
  AgentMemoryGroupOverview,
} from './type';
import {
  SUMMARY_STRUCTURED_CHIP_KEYS,
  SUMMARY_STRUCTURED_LIST_KEYS,
  formatMemoryTime,
  formatTimeRange,
  structuredChipItems,
  structuredListItems,
} from './memoryUtils';
import { StateBlock } from './memoryShared';
import styles from './memory.module.scss';

interface Props {
  agentId: number;
  groups: AgentMemoryGroupOverview[];
  groupId: number | null;
  onGroupChange: (groupId: number | null) => void;
  refreshKey: number;
}

interface TreeBranchProps {
  node: AgentSummaryTreeNode;
  expanded: Set<number>;
  selectedId: number | null;
  onToggle: (nodeId: number) => void;
}

interface StructuredSection {
  key: string;
  items: { text: string; seq?: number }[];
}

interface ChipSection {
  key: string;
  items: string[];
}

function collectListSections(node: AgentSummaryTreeNode): StructuredSection[] {
  return SUMMARY_STRUCTURED_LIST_KEYS.map((key) => ({
    key,
    items: structuredListItems(node.structured?.[key]),
  })).filter((section) => section.items.length > 0);
}

function collectChipSections(node: AgentSummaryTreeNode): ChipSection[] {
  return SUMMARY_STRUCTURED_CHIP_KEYS.map((key) => ({
    key,
    items: structuredChipItems(node.structured?.[key]),
  })).filter((section) => section.items.length > 0);
}

function nodeHasDetail(node: AgentSummaryTreeNode): boolean {
  return (
    Boolean(node.content) ||
    collectListSections(node).length > 0 ||
    collectChipSections(node).length > 0 ||
    node.sourceMsgIds.length > 0 ||
    node.children.length > 0
  );
}

// 在树中查找指定节点（用于在树图下方展示其详情）。
function findNode(nodes: AgentSummaryTreeNode[], targetId: number | null): AgentSummaryTreeNode | null {
  if (targetId == null) return null;
  for (const node of nodes) {
    if (node.id === targetId) return node;
    const found = findNode(node.children, targetId);
    if (found) return found;
  }
  return null;
}

// 节点详情（树图下方）：展示 content/structured/sourceMsgIds 与元数据。
function NodeDetail({ node }: { node: AgentSummaryTreeNode }): ReactNode {
  const { t } = useLang();
  const listSections = collectListSections(node);
  const chipSections = collectChipSections(node);
  return (
    <div className={styles.treeDetailPanel} data-testid={`agent-memory-detail-${node.id}`}>
      <div className={styles.treeDetailContent}>
        {node.content || t('agent.memory.summaryTree.noContent')}
      </div>
      {listSections.map((section) => (
        <div key={section.key} className={styles.structuredGroup}>
          <span className={styles.structuredLabel}>
            {t(`agent.memory.summaryTree.structured.${section.key}`)}
          </span>
          <ul className={styles.structuredList}>
            {section.items.map((item, idx) => (
              <li key={`${section.key}-${idx}`}>
                {item.text}
                {item.seq ? ` (seq ${item.seq})` : ''}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {chipSections.map((section) => (
        <div key={section.key} className={styles.structuredGroup}>
          <span className={styles.structuredLabel}>
            {t(`agent.memory.summaryTree.structured.${section.key}`)}
          </span>
          <div className={styles.chips}>
            {section.items.map((item, idx) => (
              <span key={`${section.key}-${idx}`} className={styles.chip}>
                {item}
              </span>
            ))}
          </div>
        </div>
      ))}
      <div className={styles.treeNodeMeta}>
        {node.sourceMsgIds.length > 0 && (
          <span>
            {t('agent.memory.summaryTree.sourceMsgs')}: {node.sourceMsgIds.join(', ')}
          </span>
        )}
        {node.childIds.length > 0 && (
          <span>
            {t('agent.memory.summaryTree.childIds')}: {node.childIds.join(', ')}
          </span>
        )}
        {node.model && (
          <span>
            {t('agent.memory.summaryTree.model')}: {node.model}
          </span>
        )}
        {node.promptVersion && (
          <span>
            {t('agent.memory.summaryTree.promptVersion')}: {node.promptVersion}
          </span>
        )}
        <span>
          {t('agent.memory.summaryTree.version')}: {node.version}
        </span>
        <span>
          {t('agent.memory.summaryTree.tokenCount')}: {node.tokenCount}
        </span>
        {(node.timeFrom || node.timeTo) && (
          <span>
            {t('agent.memory.summaryTree.timeRange')}: {formatTimeRange(node.timeFrom, node.timeTo)}
          </span>
        )}
        {node.createdAt && (
          <span>
            {t('agent.memory.summaryTree.createdAt')}: {formatMemoryTime(node.createdAt)}
          </span>
        )}
        {node.updatedAt && (
          <span>
            {t('agent.memory.summaryTree.updatedAt')}: {formatMemoryTime(node.updatedAt)}
          </span>
        )}
      </div>
    </div>
  );
}

// 递归渲染一棵子树：节点卡片在上，展开后子节点横向排列并用连接线相接。
function TreeBranch({ node, expanded, selectedId, onToggle }: TreeBranchProps): ReactNode {
  const { t } = useLang();
  const isExpanded = expanded.has(node.id);
  const showChildren = node.children.length > 0 && isExpanded;
  const canToggle = nodeHasDetail(node);
  const isSelected = selectedId === node.id;

  return (
    <div
      className={styles.branchItem}
      data-level={node.level}
      data-testid={`agent-memory-node-${node.id}`}
    >
      <button
        type="button"
        className={styles.treeCard}
        data-expanded={isExpanded || undefined}
        data-selected={isSelected || undefined}
        aria-expanded={canToggle ? isExpanded : undefined}
        onClick={() => canToggle && onToggle(node.id)}
        disabled={!canToggle}
        data-testid={`agent-memory-toggle-${node.id}`}
      >
        <span className={styles.treeCardHead}>
          <span className={styles.treeLevel}>{t('agent.memory.summaryTree.level', { level: node.level })}</span>
          {canToggle && (
            <span className={styles.treeCardChevron} aria-hidden="true">
              {isExpanded ? '▾' : '▸'}
            </span>
          )}
        </span>
        <span className={styles.treeNodeTitle}>
          {node.title || t('agent.memory.summaryTree.untitled')}
        </span>
        <span className={styles.treeSeq}>
          {t('agent.memory.summaryTree.seqRange', { from: node.seqFrom, to: node.seqTo })}
        </span>
      </button>
      {showChildren && (
        <>
          <span className={styles.linkStem} aria-hidden="true" />
          <div className={styles.branchChildren}>
            {node.children.map((child) => (
              <TreeBranch
                key={child.id}
                node={child}
                expanded={expanded}
                selectedId={selectedId}
                onToggle={onToggle}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function SummaryTreePanel({ agentId, groups, groupId, onGroupChange, refreshKey }: Props) {
  const { t } = useLang();
  const [meta, setMeta] = useState<AgentSummaryTrees | null>(null);
  const [detail, setDetail] = useState<AgentSummaryTreeGroup | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailFailed, setDetailFailed] = useState(false);
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [selectedId, setSelectedId] = useState<number | null>(null);
  // 请求序号：丢弃过期响应，防竞态。
  const reqSeq = useRef(0);
  // 回调放进 ref，避免组件的 effect 因父级每次渲染传新函数而重复请求。
  const onGroupChangeRef = useRef(onGroupChange);
  onGroupChangeRef.current = onGroupChange;

  const load = useCallback(
    async (targetGroupId: number | null) => {
      const seq = ++reqSeq.current;
      setLoading(true);
      setFailed(false);
      setDetail(null);
      setDetailFailed(false);
      setDetailLoading(false);
      setExpanded(new Set());
      setSelectedId(null);
      try {
        const list = await getAgentSummaryTrees(agentId);
        if (seq !== reqSeq.current) return;
        setMeta(list);
        // summary-tree 必须选定具体群：未指定时回退到第一个群。
        const resolved = targetGroupId ?? list.groups[0]?.groupId ?? null;
        if (resolved == null) return;
        if (resolved !== targetGroupId) onGroupChangeRef.current(resolved);
        setDetailLoading(true);
        try {
          const tree = await getAgentSummaryTrees(agentId, resolved);
          if (seq !== reqSeq.current) return;
          const group = tree.groups[0] ?? null;
          setDetail(group);
          if (group) {
            // 默认展开一层：展开顶层节点以露出其直接子节点。
            const defaultExpanded = new Set((group.tree ?? []).map((node) => node.id));
            setExpanded(defaultExpanded);
            setSelectedId(group.tree?.[0]?.id ?? null);
          }
        } catch {
          if (seq !== reqSeq.current) return;
          setDetailFailed(true);
        } finally {
          if (seq === reqSeq.current) setDetailLoading(false);
        }
      } catch {
        if (seq !== reqSeq.current) return;
        setFailed(true);
      } finally {
        if (seq === reqSeq.current) setLoading(false);
      }
    },
    [agentId],
  );

  // 受控：agentId / groupId / refreshKey 任一变化都重新加载列表与当前群树。
  // 用户下拉切群只调用 onGroupChange(next)，由父级更新 groupId 后经此 effect 触发加载，避免重复请求。
  useEffect(() => {
    void load(groupId);
  }, [load, groupId, refreshKey]);

  const handleGroupChange = (nextGroupId: number | null) => {
    onGroupChange(nextGroupId);
  };

  const toggleNode = (nodeId: number) => {
    setSelectedId(nodeId);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  if (loading) {
    return <StateBlock kind="loading" testId="agent-summary-tree-loading" />;
  }
  if (failed) {
    return (
      <StateBlock
        kind="error"
        title={t('agent.memory.common.error')}
        testId="agent-summary-tree-error"
      >
        <button
          type="button"
          className={styles.pagerBtn}
          onClick={() => void load(groupId)}
          data-testid="agent-summary-tree-retry"
        >
          {t('agent.memory.common.retry')}
        </button>
      </StateBlock>
    );
  }
  if (!meta || meta.groups.length === 0 || groups.length === 0) {
    return (
      <StateBlock
        kind="empty"
        title={t('agent.memory.summaryTree.noGroup')}
        testId="agent-summary-tree-empty"
      />
    );
  }

  const groupMeta = groups.find((g) => g.groupId === groupId) ?? null;
  // detail 必须属于当前选中的群：避免 groupId 已切换但旧群 tree 仍在渲染时，出现「旧群 tree 配新群标题」。
  const head = detail && detail.groupId === groupId ? detail : null;
  // 节点数优先取当前群的 detail.nodeCount，其次 overview 中该群的 summaryNodeCount。
  const currentNodeCount = head?.nodeCount ?? groupMeta?.summaryNodeCount ?? 0;
  const roots = head?.tree ?? [];
  const selectedNode = findNode(roots, selectedId);

  return (
    <>
      <div className={styles.toolbar}>
        <label className={styles.toolbarGroup}>
          <span>{t('agent.memory.common.groupLabel')}</span>
          <Select<string>
            className={styles.select}
            size="sm"
            value={groupId == null ? '' : String(groupId)}
            options={groups.map((group) => ({
              value: String(group.groupId),
              label: t('agent.memory.common.groupOption', { id: group.groupId }),
            }))}
            onChange={(raw) => handleGroupChange(Number(raw))}
            testId="agent-summary-tree-group-select"
          />
        </label>
        <div className={styles.toolbarSpacer} />
        <div className={styles.toolbarMeta}>
          <span className={styles.badge} data-testid="agent-summary-tree-node-count">
            {t('agent.memory.summaryTree.nodeCount', { count: currentNodeCount })}
          </span>
          {groupMeta && (
            <span className={styles.badge}>
              {t('agent.memory.summaryTree.maxLevel', { level: groupMeta.maxLevel })}
            </span>
          )}
        </div>
      </div>

      {groupMeta && (
        <div className={styles.treeMeta} data-testid="agent-summary-tree-meta">
          <span className={styles.treeMetaItem}>
            {t('agent.memory.summaryTree.conversationId')}:{' '}
            <span className={styles.treeMetaValue}>{groupMeta.conversationId}</span>
          </span>
          <span className={styles.treeMetaItem}>
            {t('agent.memory.summaryTree.watermark')}:{' '}
            <span className={styles.treeMetaValue}>
              {groupMeta.summaryThroughSeq > 0
                ? t('agent.memory.summaryTree.coverage', { seq: groupMeta.summaryThroughSeq })
                : t('agent.memory.summaryTree.noCoverage')}
            </span>
          </span>
          <span className={styles.treeMetaItem}>
            {t('agent.memory.summaryTree.summaryStatus')}:{' '}
            <span className={styles.treeMetaValue}>{groupMeta.summaryStatus}</span>
          </span>
          {head?.summaryError && (
            <span className={styles.treeMetaItem}>
              {t('agent.memory.summaryTree.summaryError')}:{' '}
              <span className={styles.treeMetaValue}>{head.summaryError}</span>
            </span>
          )}
          {head?.latestUpdatedAt && (
            <span className={styles.treeMetaItem}>
              {t('agent.memory.summaryTree.updatedAt')}:{' '}
              <span className={styles.treeMetaValue}>{formatMemoryTime(head.latestUpdatedAt)}</span>
            </span>
          )}
          {typeof head?.rootCount === 'number' && (
            <span className={styles.treeMetaItem}>
              {t('agent.memory.summaryTree.rootCount', { count: head.rootCount })}
            </span>
          )}
        </div>
      )}

      {detailLoading ? (
        <StateBlock kind="loading" testId="agent-summary-tree-detail-loading" />
      ) : detailFailed ? (
        <StateBlock
          kind="error"
          title={t('agent.memory.summaryTree.detailLoadFail')}
          testId="agent-summary-tree-detail-error"
        >
          <button
            type="button"
            className={styles.pagerBtn}
            onClick={() => groupId != null && void load(groupId)}
            data-testid="agent-summary-tree-detail-retry"
          >
            {t('agent.memory.common.retry')}
          </button>
        </StateBlock>
      ) : roots.length === 0 ? (
        <StateBlock
          kind="empty"
          title={t('agent.memory.summaryTree.empty')}
          testId="agent-summary-tree-detail-empty"
        />
      ) : (
        <>
          <div className={styles.treeCanvas} data-testid="agent-summary-tree">
            <div className={styles.treeForest}>
              {roots.map((root) => (
                <TreeBranch
                  key={root.id}
                  node={root}
                  expanded={expanded}
                  selectedId={selectedId}
                  onToggle={toggleNode}
                />
              ))}
            </div>
          </div>
          {selectedNode && expanded.has(selectedNode.id) && <NodeDetail node={selectedNode} />}
        </>
      )}
    </>
  );
}

export default SummaryTreePanel;
