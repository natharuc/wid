import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { LiveProvider } from './live';
import { RouterProvider } from './router';
import { WorkContextProvider } from './WorkContext';
import './framework.css';

createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <RouterProvider>
      <WorkContextProvider>
        <LiveProvider>
          <App />
        </LiveProvider>
      </WorkContextProvider>
    </RouterProvider>
  </React.StrictMode>,
);
