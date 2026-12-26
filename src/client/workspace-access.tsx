import { useEffect, useState, type ComponentType } from 'react';
import { readCollection, type RepositorySummary } from './api.ts';
import { usePolled } from './hooks.ts';
import { isPending } from './format.ts';
import { expireRepositoryAccess, repositoryAccessCurrent, subscribeRepositoryAccessLoss } from './repository-access.ts';
import { workspaceStore } from './store.ts';

/** Discard mounted repository data when the original public proof is lost. */
export function RepositoryAccessBoundary({ Session }: {Session:ComponentType}) {
  const [epoch,setEpoch]=useState(0);
  useEffect(()=>{
    const unsubscribe=subscribeRepositoryAccessLoss((id)=>{
      const current=workspaceStore().getState();
      if(current.repository?.toLowerCase()!==id)return;
      // Keep only the saved address, not the previous report/file/impact.
      // Remount tears down existing map, chat, request effects and local views.
      current.openFromStart(current.repository);
      setEpoch(n=>n+1);
    });
    const verifyClock=()=>expireRepositoryAccess();
    window.addEventListener('focus',verifyClock);
    document.addEventListener('visibilitychange',verifyClock);
    return ()=>{unsubscribe();window.removeEventListener('focus',verifyClock);document.removeEventListener('visibilitychange',verifyClock);};
  },[]);
  return <Session key={epoch}/>;
}

/** Collection metadata and passive access checks, separate from workspace composition. */
export function useWorkspaceCollection(selected:string|undefined) {
  const [pendingList, setPendingList] = useState(false);
  const [repositories, reloadRepositories] = usePolled(readCollection, 'repositories', pendingList);
  const repositoryList = repositories?.state === 'ready' ? repositories.value.repositories.filter(repositoryAccessCurrent) : [];
  const savedAddresses = repositories?.state === 'ready' ? repositories.value.savedAddresses : [];
  const anyPending = repositoryList.some((candidate) => isPending(candidate.status));
  if (anyPending !== pendingList) setPendingList(anyPending);
  // Use the accepted POST response while the visitor's repository list refreshes.
  const [accepted, setAccepted] = useState<RepositorySummary>();
  const selectedId = selected?.toLowerCase();
  const repository = repositoryList.find((candidate) => candidate.id.toLowerCase() === selectedId)
    ?? (accepted && accepted.id.toLowerCase() === selectedId && repositoryAccessCurrent(accepted) ? accepted : undefined);
  // Passive collection checks never renew server proof or enqueue work. They
  // discover earlier sticky revocation while an existing workspace is visible.
  useEffect(()=>{
    if(!repository?.accessScope)return;
    const timer=setInterval(reloadRepositories,15_000);
    return ()=>clearInterval(timer);
  },[repository?.id,repository?.accessScope]);
  return {repositories, repositoryList, savedAddresses, repository, setAccepted, reloadRepositories};
}
