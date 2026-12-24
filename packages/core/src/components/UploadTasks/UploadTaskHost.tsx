import React, { useEffect } from 'react';
import { useOptionalUploadTaskService } from '@kn/common';
import { UploadTaskPanel } from './UploadTaskPanel';

export const UploadTaskHost: React.FC = () => {
    const service = useOptionalUploadTaskService();

    useEffect(() => {
        if (!service) return;
        const resumeWaiting = () => {
            service.getSnapshot().tasks.forEach((task) => {
                if (task.status === 'CANCELLING') void service.cancel(task.id);
                else if (task.status === 'WAITING_FOR_NETWORK' || task.status === 'QUEUED') void service.resume(task.id);
            });
        };
        void service.initialize().then(() => {
            if (navigator.onLine) resumeWaiting();
        });
        window.addEventListener('online', resumeWaiting);
        return () => window.removeEventListener('online', resumeWaiting);
    }, [service]);

    // Local-first uploads are direct file writes; there is no background task
    // service to show a panel for.
    if (!service) return null;
    return <UploadTaskPanel />;
};
