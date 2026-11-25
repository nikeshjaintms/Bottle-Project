import { useState, useEffect, useRef } from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { useNavigate } from 'react-router-dom';
import { getFullImageUrl } from '../utils/imageUrl';
import api from '../services/api';
import { useFinancialYear } from '../context/FinancialYearContext';

function formatFYDisplay(fy) {
  if (!fy || String(fy).trim().toLowerCase() === 'all' || String(fy).trim().toLowerCase() === 'all years') return 'All years';
  const match = String(fy).match(/(\d{4})/);
  if (match) {
    const startYear = parseInt(match[1], 10);
    return `FY ${startYear}-${startYear + 1}`;
  }
  return String(fy);
}

export default function Topbar({ collapsed, onToggle, onLogout }) {
  const [showDropdown, setShowDropdown] = useState(false);
  const [showFYDropdown, setShowFYDropdown] = useState(false);
  const { selectedFY, setFinancialYear, availableFYs } = useFinancialYear();

  const fyDropdownRef = useRef(null);
  const navigate = useNavigate();
  const dispatch = useDispatch();
  const { user } = useSelector((state) => state.auth);

  const userRole = typeof user?.role === 'object' ? user.role.name : user?.role;
  const displayName = user?.name || (userRole ? userRole.charAt(0).toUpperCase() + userRole.slice(1) : 'Admin');
  const imageUrl = getFullImageUrl(user?.image);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (fyDropdownRef.current && !fyDropdownRef.current.contains(e.target)) {
        setShowFYDropdown(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);

    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, []);

  const handleSelectFY = (fyVal) => {
    setFinancialYear(fyVal);
    setShowFYDropdown(false);
  };

  const goToChangePassword = () => {
    setShowDropdown(false);
    navigate('/change-password');
  };

  return (
    <header className="topbar no-print">
      <button className="topbar-toggle" onClick={onToggle} title="Toggle Sidebar">
        <i className={`bi ${collapsed ? 'bi-layout-sidebar' : 'bi-layout-sidebar-inset'}`} />
      </button>

      <div className="topbar-center d-flex align-items-center justify-content-center" style={{ flex: 1 }}>
        {/* Navbar Financial Year Selector - Topbar themed */}
        <div className="position-relative" ref={fyDropdownRef}>
          <button
            type="button"
            onClick={() => setShowFYDropdown(!showFYDropdown)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              backgroundColor: 'rgba(255, 255, 255, 0.05)',
              border: '1px solid rgba(255, 255, 255, 0.1)',
              borderRadius: '10px',
              padding: '8px 16px',
              color: '#ffffff',
              fontWeight: 600,
              fontSize: '14px',
              cursor: 'pointer',
              outline: 'none',
              boxShadow: 'none',
              transition: 'var(--transition)',
            }}
            onMouseEnter={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(99, 102, 241, 0.15)';
              e.currentTarget.style.borderColor = 'var(--accent)';
              e.currentTarget.style.color = 'var(--accent)';
            }}
            onMouseLeave={(e) => {
              e.currentTarget.style.backgroundColor = 'rgba(255, 255, 255, 0.05)';
              e.currentTarget.style.borderColor = 'rgba(255, 255, 255, 0.1)';
              e.currentTarget.style.color = '#ffffff';
            }}
            title="Select Financial Year"
          >
            {/* Calendar Icon */}
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              style={{ flexShrink: 0 }}
            >
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
              <line x1="16" y1="2" x2="16" y2="6" />
              <line x1="8" y1="2" x2="8" y2="6" />
              <line x1="3" y1="10" x2="21" y2="10" />
            </svg>
            <span>{formatFYDisplay(selectedFY)}</span>
            <span style={{ fontSize: '9px', marginLeft: '4px', opacity: 0.7 }}>
              {showFYDropdown ? '▲' : '▼'}
            </span>
          </button>

          {showFYDropdown && (
            <div
              style={{
                position: 'absolute',
                top: 'calc(100% + 8px)',
                left: '50%',
                transform: 'translateX(-50%)',
                minWidth: '180px',
                maxWidth: 'calc(100vw - 32px)',
                backgroundColor: '#1e2130',
                borderRadius: '12px',
                boxShadow: '0 10px 40px rgba(0, 0, 0, 0.5)',
                border: '1px solid var(--sidebar-border)',
                padding: '6px 0',
                zIndex: 1050,
                whiteSpace: 'nowrap',
                maxHeight: '300px',
                overflowY: 'auto'
              }}
            >
              {availableFYs.map((fy) => {
                const isSelected = formatFYDisplay(selectedFY) === formatFYDisplay(fy);
                return (
                  <div
                    key={fy}
                    onClick={() => handleSelectFY(fy)}
                    style={{
                      padding: '10px 16px',
                      fontSize: '13px',
                      fontWeight: isSelected ? 600 : 500,
                      color: isSelected ? 'var(--accent)' : 'var(--sidebar-text)',
                      backgroundColor: isSelected ? 'rgba(0, 174, 239, 0.12)' : 'transparent',
                      cursor: 'pointer',
                      transition: 'var(--transition)'
                    }}
                    onMouseEnter={(e) => {
                      if (!isSelected) {
                        e.currentTarget.style.backgroundColor = 'rgba(255, 255, 255, 0.05)';
                        e.currentTarget.style.color = 'var(--accent)';
                      }
                    }}
                    onMouseLeave={(e) => {
                      if (!isSelected) {
                        e.currentTarget.style.backgroundColor = 'transparent';
                        e.currentTarget.style.color = 'var(--sidebar-text)';
                      }
                    }}
                  >
                    {formatFYDisplay(fy)}
                  </div>
                );
              })}
              <div
                onClick={() => handleSelectFY('all')}
                style={{
                  padding: '10px 16px',
                  fontSize: '13px',
                  fontWeight: selectedFY === 'all' ? 600 : 500,
                  color: selectedFY === 'all' ? 'var(--accent)' : 'var(--sidebar-text)',
                  backgroundColor: selectedFY === 'all' ? 'rgba(0, 174, 239, 0.12)' : 'transparent',
                  cursor: 'pointer',
                  borderTop: '1px solid var(--sidebar-border)',
                  transition: 'var(--transition)'
                }}
                onMouseEnter={(e) => {
                  if (selectedFY !== 'all') {
                    e.currentTarget.style.backgroundColor = 'rgba(255, 255, 255, 0.05)';
                    e.currentTarget.style.color = 'var(--accent)';
                  }
                }}
                onMouseLeave={(e) => {
                  if (selectedFY !== 'all') {
                    e.currentTarget.style.backgroundColor = 'transparent';
                    e.currentTarget.style.color = 'var(--sidebar-text)';
                  }
                }}
              >
                All years
              </div>
            </div>
          )}
        </div>
      </div>

      <div className="ms-auto topbar-actions d-flex align-items-center gap-3">

        <div
          className="user-dropdown"
          onClick={() => setShowDropdown(!showDropdown)}
        >
          <div className="topbar-avatar" style={{ width: 40, height: 40, borderRadius: '50%', overflow: 'hidden', flexShrink: 0, background: 'transparent' }}>
            {imageUrl ? (
              <img
                src={imageUrl}
                alt={displayName}
                style={{
                  width: '100%',
                  height: '100%',
                  objectFit: 'cover'
                }}
                onError={(e) => {
                  e.target.style.display = 'none';
                  e.target.nextElementSibling.style.display = 'flex';
                }}
              />
            ) : null}
            <div
              style={{
                width: '100%',
                height: '100%',
                background: 'transparent',
                display: imageUrl ? 'none' : 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                padding: '4px'
              }}
            >
              <img src="/favicon.svg" alt="Logo" style={{ height: '100%', width: '100%', objectFit: 'contain' }} />
            </div>
          </div>
          <span className="user-name-text">Hi, {displayName}</span>
          <i className={`bi bi-chevron-down ms-2 ${showDropdown ? 'rotate-180' : ''}`} style={{ fontSize: '10px', color: 'var(--text-muted)', transition: 'transform 0.2s' }} />

          <div
            className={`dropdown-menu ${showDropdown ? 'show' : ''}`}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="px-3 py-2 border-bottom">
              <p className="mb-0 fw-bold text-white" style={{ fontSize: '13px' }}>{displayName}</p>
              <p className="mb-0 text-muted" style={{ fontSize: '11px' }}>{user?.email || 'admin@nexus.io'}</p>
            </div>
            <button className="dropdown-item" onClick={goToChangePassword}>
              <i className="bi bi-shield-lock" />
              <span>Change Password</span>
            </button>
            <div className="dropdown-divider" />
            <button className="dropdown-item text-danger" onClick={() => {
              setShowDropdown(false);
              onLogout();
            }}>
              <i className="bi bi-box-arrow-right" />
              <span>Logout</span>
            </button>
          </div>
        </div>
      </div>
    </header>
  );
}
