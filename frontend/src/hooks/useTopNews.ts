import { useEffect, useState } from 'react';
import { useSocket } from '@/context/socketContext';
import { NewsArticle, TopNewsPayload } from '@/interfaces/news';

export function useTopNews() {
  const [news, setNews] = useState<NewsArticle[] | null>(null);
  const { socket, connected, userReady } = useSocket();

  useEffect(() => {
    if (!socket || !connected || !userReady) return;

    const handler = (payload: TopNewsPayload) => {
      if (payload.status === 'success' && Array.isArray(payload.data)) {
        setNews(payload.data);
      }
    };

    // listen for updates
    socket.on('newsUpdate', handler);

    // Get top news
    socket.emit('topNewsRequest');

    return () => {
      socket.off('newsUpdate', handler);
    };
  }, [socket, connected, userReady]);

  return news;
}
