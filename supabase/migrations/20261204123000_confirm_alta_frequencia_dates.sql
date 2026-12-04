update public.events
set starts_on = date '2027-02-06',
    ends_on = date '2027-02-09',
    dates_confirmed = true
where participant_portal_key = 'alta-frequencia-2027';
