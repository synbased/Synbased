import HelpButton from '@/components/HelpButton';
import { useState, useEffect, useRef } from 'react';
import Layout from '@/components/Layout';
import Table from '@/components/Table';
import Pagination from '@/components/Pagination';
import SelectionBar from '@/components/SelectionBar';
import ToolButton from '@/components/ToolButton';
import SearchInput from '@/components/SearchInput';
import { usePagination } from '@/hooks/usePagination';
import Link from 'next/link';
import { Ellipsis, Check, Trash2, Search, Users } from 'lucide-react';
import type { Customer } from '@/lib/supabase';
import { useConfirm } from '@/hooks/useConfirm';
import { getCustomerDisplayName } from '@/lib/utils';
import { SkeletonTable } from '@/components/Skeleton';

export default function Customers() {
  const { confirm } = useConfirm();
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [searchTerm, setSearchTerm] = useState('');

  // Zoeken op naam, bedrijf, klantnummer, e-mail, telefoon en plaats
  const term = searchTerm.trim().toLowerCase();
  const filtered = term
    ? customers.filter((customer) =>
        [getCustomerDisplayName(customer), customer.company_name, customer.customer_number, customer.email, customer.phone, customer.city]
          .some(value => String(value || '').toLowerCase().includes(term))
      )
    : customers;
  // Lange lijsten in pagina's; selecteren gaat over wat er gevonden is
  const pagination = usePagination(filtered);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [openDropdownId, setOpenDropdownId] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const dropdownRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    fetchCustomers();
  }, []);

  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setOpenDropdownId(null);
      }
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const fetchCustomers = async () => {
    try {
      const res = await fetch('/api/customers');
      const data = await res.json();
      setCustomers(data);
    } catch (error) {
      console.error('Error fetching customers:', error);
    } finally {
      setIsLoading(false);
    }
  };

  const handleDelete = async (id: number) => {
    const confirmed = await confirm({
      title: 'Klant verwijderen',
      message: 'Weet je zeker dat je deze klant wilt verwijderen?',
      confirmText: 'Verwijderen',
      negative: true,
      cancelText: 'Annuleren'
    });

    if (!confirmed) return;

    try {
      await fetch(`/api/customers/${id}`, { method: 'DELETE' });
      fetchCustomers();
    } catch (error) {
      console.error('Error deleting customer:', error);
    }
  };

  const handleSelectAll = () => {
    if (selectedIds.length === filtered.length) {
      setSelectedIds([]);
    } else {
      setSelectedIds(filtered.map(c => c.id));
    }
  };

  const handleSelectOne = (id: number) => {
    if (selectedIds.includes(id)) {
      setSelectedIds(selectedIds.filter(selectedId => selectedId !== id));
    } else {
      setSelectedIds([...selectedIds, id]);
    }
  };

  const handleBulkDelete = async () => {
    const confirmed = await confirm({
      title: 'Klanten verwijderen',
      message: `Weet je zeker dat je ${selectedIds.length} klant(en) wilt verwijderen?`,
      confirmText: 'Verwijderen',
      negative: true,
      cancelText: 'Annuleren'
    });

    if (!confirmed) return;

    try {
      await Promise.all(
        selectedIds.map(id => fetch(`/api/customers/${id}`, { method: 'DELETE' }))
      );
      setSelectedIds([]);
      fetchCustomers();
    } catch (error) {
      console.error('Error deleting customers:', error);
    }
  };

  const handleDuplicate = async (customer: Customer) => {
    try {
      await fetch('/api/customers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: `${customer.name} (kopie)`,
          email: customer.email,
          phone: customer.phone,
          address: customer.address,
        }),
      });
      fetchCustomers();
      setOpenDropdownId(null);
    } catch (error) {
      console.error('Error duplicating customer:', error);
    }
  };

  if (isLoading) {
    return (
      <Layout title="Klanten">
        <div className="header">
          <h1>Klanten <HelpButton topic="customers" /></h1>
          <div className="actions">
            <SearchInput value={searchTerm} label="Zoeken in klanten" onChange={setSearchTerm} />
            <Link href="/app/customers/new" className="button">
              Klant toevoegen
            </Link>
          </div>
        </div>
        <SkeletonTable columns={5} />
      </Layout>
    );
  }

  return (
    <Layout title="Klanten">
      <div className="header">
        <h1>Klanten <HelpButton topic="customers" /></h1>
        <div className="actions">
          <SearchInput value={searchTerm} label="Zoeken in klanten" onChange={setSearchTerm} />
          <Link href="/app/customers/new" className="button">
            Klant toevoegen
          </Link>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div className="empty-state">
          {searchTerm ? <Search size={22} /> : <Users size={22} />}
          <h2>{searchTerm ? 'Geen klanten gevonden' : 'Geen klanten'}</h2>
          <p>
            {searchTerm
              ? 'Probeer een andere zoekterm.'
              : 'Je hebt nog geen klanten toegevoegd. Begin met het toevoegen van je eerste klant.'}
          </p>
        </div>
      ) : (
        <>
        <Table
          headers={[
            <button
              key="select-all"
              type="button"
              role="checkbox"
              className="checkbox"
              aria-checked={
                selectedIds.length === filtered.length
                  ? true
                  : selectedIds.length === 0
                    ? false
                    : "mixed"
              }
              data-state={
                selectedIds.length === filtered.length
                  ? "checked"
                  : selectedIds.length === 0
                    ? "unchecked"
                    : "indeterminate"
              }
              aria-label="Select all rows"
              onClick={handleSelectAll}
            >
              {(selectedIds.length > 0) && <Check size={14} />}
            </button>,
            'Klantnummer',
            'Naam',
            'E-mailadres',
            ''
          ]}
        >
          {pagination.pageItems.map((customer, index) => (
            <tr
              key={customer.id}
              className={selectedIds.includes(customer.id) ? 'selected' : ''}
            >
              <td>
                <button
                  type="button"
                  role="checkbox"
                  aria-checked={selectedIds.includes(customer.id)}
                  aria-label={`Select row ${customer.name}`}
                  onClick={() => handleSelectOne(customer.id)}
                  className="checkbox"
                >
                  {selectedIds.includes(customer.id) && <Check size={14} />}
                </button>
              </td>
              <td>{customer.customer_number || '-'}</td>
              <td>{getCustomerDisplayName(customer)}</td>
              <td>{customer.email || '-'}</td>
              <td className="actions">
                <div
                  // Onderaan de tabel klapt het menu omhoog, anders valt het buiten beeld
                  className={`action-dropdown${index >= pagination.pageItems.length - 4 && pagination.pageItems.length > 4 ? ' up' : ''}`}
                  ref={openDropdownId === customer.id ? dropdownRef : null}
                >
                  <button
                    onClick={() => setOpenDropdownId(openDropdownId === customer.id ? null : customer.id)}
                  >
                    <Ellipsis size={18} />
                  </button>
                  {openDropdownId === customer.id && (
                    <div className="action-menu">
                      <Link href={`/app/customers/${customer.id}`} className="edit">
                        Bewerken
                      </Link>
                      <Link href="" className="copy" onClick={() => handleDuplicate(customer)}>
                        Kopiëren
                      </Link>
                      <Link
                        href=""
                        className="delete"
                        onClick={() => {
                          setOpenDropdownId(null);
                          handleDelete(customer.id);
                        }}
                      >
                        Verwijderen
                      </Link>
                    </div>
                  )}
                </div>
              </td>
            </tr>
          ))}
        </Table>

        <Pagination
          page={pagination.page}
          pageCount={pagination.pageCount}
          pageSize={pagination.pageSize}
          onPageChange={pagination.setPage}
          onPageSizeChange={pagination.setPageSize}
        />
        </>
      )}
      <SelectionBar count={selectedIds.length} noun={['klant', 'klanten']} onClear={() => setSelectedIds([])}>
        <ToolButton title="Verwijderen" className="delete" onClick={handleBulkDelete}>
          <Trash2 size={15} />
        </ToolButton>
      </SelectionBar>
    </Layout>
  );
}
