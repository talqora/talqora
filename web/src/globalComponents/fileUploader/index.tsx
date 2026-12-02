// 文件上传组件
// 功能：
// 1. 单文件/多文件上传（选择即传，无需二次确认）
// 2. 大文件分片上传，突破浏览器和服务器对单次请求大小的限制
// 3. 文件秒传（MD5 校验）与断点续传
// 4. 实时进度显示、失败重试
// 5. 图片缩略图预览
//
// 上传实现统一在 utils/upload.ts（走 axios：自动带 HttpOnly cookie + X-CSRF-Token）。
// 旧版这里用裸 XHR 直打 /api/upload/single，缺 CSRF 头会被后端 403，文件其实从未真正上传成功。
import React, { useState, useCallback, useEffect, useMemo, useRef } from 'react';
// antD UI组件库：文件上传 按钮 进度条 全局提示 列表 卡片容器 标签 间距
import { Upload, Button, Progress, message, List, Card, Tag, Space } from 'antd';
// antD图标库
import {
  DeleteOutlined, // 删除
  FileOutlined,   // 文件
  ReloadOutlined, // 重试
} from '@ant-design/icons';
// 工具函数和类型定义
import {
  type FileItem,        // 文件项类型定义
  type UploadConfig,    // 上传配置类型定义
  defaultConfig,        // 默认配置
  generateFileId,       // 生成文件唯一ID
  validateFile,         // 验证文件
  formatFileSize,       // 格式化文件大小
  uploadFile,           // 真实上传（axios + 秒传 + 分片）
} from '../../utils/upload';

import uploaderStyle from './style.module.scss';

// props参数
interface FileUploaderProps {
  config?: Partial<UploadConfig>;           // 可选的配置参数（部分配置）
  multiple?: boolean;                       // 是否允许多文件选择
  onSuccess?: (files: FileItem[]) => void;  // 单个文件上传成功回调（可能调用多次）
  onError?: (error: string) => void;        // 上传失败回调
}

const FileUploader: React.FC<FileUploaderProps> = ({
  config = {},        // 默认空配置对象
  multiple = true,    // 默认允许多文件选择
  onSuccess,          // 成功回调
  onError             // 错误回调
}) => {
  const [files, setFiles] = useState<FileItem[]>([]);
  const previewsRef = useRef<string[]>([]);

  // 合并配置：用户传入优先
  const uploadConfig = useMemo(() => ({ ...defaultConfig, ...config }), [config]);

  // 卸载时释放所有本地预览 objectURL
  useEffect(() => {
    const previews = previewsRef.current;
    return () => {
      previews.forEach((url) => URL.revokeObjectURL(url));
    };
  }, []);

  const patchFile = useCallback((id: string, next: Partial<FileItem>) => {
    setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...next } : f)));
  }, []);

  // 上传单个文件：成功后回填 url/md5，失败保留错误信息供重试
  const uploadOne = useCallback(async (fileItem: FileItem) => {
    patchFile(fileItem.id, { status: 'uploading', progress: 0, error: undefined });
    try {
      const result = await uploadFile(fileItem.file, uploadConfig, {
        onProgress: (progress) => patchFile(fileItem.id, { progress }),
      });
      const successFile: FileItem = {
        ...fileItem,
        name: result.name,
        size: result.size,
        type: result.type,
        status: 'success',
        progress: 100,
        url: result.url,
        md5: result.md5,
      };
      patchFile(fileItem.id, successFile);
      message.success(`${successFile.name} 上传成功`);
      onSuccess?.([successFile]);
    } catch (error) {
      const errorMsg = error instanceof Error ? error.message : '上传失败';
      patchFile(fileItem.id, { status: 'error', error: errorMsg });
      message.error(`${fileItem.name}: ${errorMsg}`);
      onError?.(errorMsg);
    }
  }, [uploadConfig, patchFile, onSuccess, onError]);

  // 文件选择处理：校验通过后直接进入上传队列（选择即传）
  const handleFileSelect = useCallback((selected: File[]) => {
    if (selected.length === 0) return;

    const accepted: FileItem[] = [];
    selected.forEach((file) => {
      const errors = validateFile(file, uploadConfig);
      if (errors.length > 0) {
        message.error(errors.join('，'));
        onError?.(errors.join('，'));
        return;
      }
      const fileItem: FileItem = {
        id: generateFileId(file),
        file,
        name: file.name,
        size: file.size,
        type: file.type,
        status: 'waiting',
        progress: 0,
      };
      if (file.type.startsWith('image/')) {
        fileItem.preview = URL.createObjectURL(file);
        previewsRef.current.push(fileItem.preview);
      }
      accepted.push(fileItem);
    });

    if (accepted.length === 0) return;
    const queue = multiple ? accepted : accepted.slice(-1);
    setFiles((prev) => (multiple ? [...prev, ...queue] : queue));
    queue.forEach((item) => void uploadOne(item));
  }, [uploadConfig, multiple, onError, uploadOne]);

  // 删除并释放预览
  const removeFile = (fileId: string) => {
    setFiles((prev) => {
      const target = prev.find((f) => f.id === fileId);
      if (target?.preview) URL.revokeObjectURL(target.preview);
      return prev.filter((f) => f.id !== fileId);
    });
  };

  const clearFiles = () => {
    files.forEach((f) => f.preview && URL.revokeObjectURL(f.preview));
    setFiles([]);
  };

  // ==================== 组件渲染 ====================

  return (
    <div className={uploaderStyle['file-uploader']}>
      <Card title="文件上传" size="small">
        <Space direction="vertical" style={{ width: '100%' }}>
          {/* 点击/拖拽区域：点击直接拉起系统选择器 */}
          <Upload.Dragger
            multiple={multiple}
            showUploadList={false}
            beforeUpload={(file) => {
              handleFileSelect([file as unknown as File]);
              return false; // 阻止 antd 默认上传，由 uploadOne 接管
            }}
          >
            <p className="ant-upload-drag-icon">
              <FileOutlined />
            </p>
            <p className="ant-upload-text">点击或拖拽文件到此区域上传</p>
            <p className="ant-upload-hint">
              支持单个或批量上传，大文件自动分片；选择后立即开始上传
            </p>
          </Upload.Dragger>

          {files.length > 0 && (
            <>
              <Button onClick={clearFiles}>清空列表</Button>

              {/* 文件列表显示区域 */}
              <List
                size="small"
                dataSource={files}
                renderItem={(file) => (
                  <List.Item
                    actions={[
                      // 删除按钮
                      <Button
                        key="remove"
                        type="text"
                        size="small"
                        icon={<DeleteOutlined />}
                        onClick={() => removeFile(file.id)}
                      />,
                      // 重试按钮（仅在错误状态显示）
                      file.status === 'error' ? (
                        <Button
                          key="retry"
                          type="text"
                          size="small"
                          icon={<ReloadOutlined />}
                          onClick={() => void uploadOne(file)}
                        >
                          重试
                        </Button>
                      ) : null,
                    ].filter(Boolean)}
                  >
                    <List.Item.Meta
                      avatar={
                        file.preview
                          ? <img className={uploaderStyle['file-uploader-preview']} src={file.preview} alt={file.name} />
                          : <FileOutlined />
                      }
                      title={
                        <Space>
                          <span>{file.name}</span>
                          {/* 状态标签 */}
                          <Tag color={
                            file.status === 'success' ? 'green' :
                            file.status === 'error' ? 'red' :
                            file.status === 'uploading' ? 'blue' : 'default'
                          }>
                            {file.status === 'waiting' && '等待上传'}
                            {file.status === 'uploading' && '上传中'}
                            {file.status === 'success' && '已完成'}
                            {file.status === 'error' && '上传失败'}
                          </Tag>
                        </Space>
                      }
                      description={
                        <Space direction="vertical" style={{ width: '100%' }}>
                          <span>{formatFileSize(file.size)}</span>
                          {/* 进度条（仅在上传中显示） */}
                          {file.status === 'uploading' && (
                            <Progress percent={file.progress} size="small" />
                          )}
                          {/* 错误信息（仅在错误状态显示） */}
                          {file.status === 'error' && (
                            <span style={{ color: 'red' }}>{file.error}</span>
                          )}
                          {/* 文件链接（仅在成功状态显示） */}
                          {file.status === 'success' && file.url && (
                            <a href={file.url} target="_blank" rel="noopener noreferrer">
                              查看文件
                            </a>
                          )}
                        </Space>
                      }
                    />
                  </List.Item>
                )}
              />
            </>
          )}
        </Space>
      </Card>
    </div>
  );
};

export default FileUploader;
